#include <node_api.h>
#include <Security/Security.h>
#include <Foundation/Foundation.h>
#include <unistd.h>
#include <pwd.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <fcntl.h>
#include <errno.h>
#include <limits.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#if NAPI_VERSION != 8 || !defined(__arm64__) || !defined(__APPLE__)
#error unsupported_target
#endif

// 未配置真实团队前，即使系统接受某个签名，也绝不能发给运行端发行资格。
static constexpr char team[] = "XXXXXXXXXX";
using Env=napi_env;
using V=napi_value;
using Info=napi_callback_info;
using S=struct stat;
static V fail(Env e,const char* why){
 const auto r=napi_throw_error(e,"ORDER_NATIVE",why);
 if(r!=napi_ok&&r!=napi_pending_exception){
  bool pending=false;
  if(napi_is_exception_pending(e,&pending)!=napi_ok||!pending)return nullptr;
 }
 return nullptr;
}
static V flag(Env e,bool b){V v;return napi_get_boolean(e,b,&v)==napi_ok?v:fail(e,"布尔值");}
static V num(Env e,int x){V v;return napi_create_int32(e,x,&v)==napi_ok?v:fail(e,"状态码");}
static V str(Env e,const char*x){V v;return napi_create_string_utf8(e,x,NAPI_AUTO_LENGTH,&v)==napi_ok?v:fail(e,"字符串");}
static V map(Env e){V v;return napi_create_object(e,&v)==napi_ok?v:fail(e,"结果对象");}
static V seal(Env e,V v){return v&&napi_object_freeze(e,v)==napi_ok?v:fail(e,"不能冻结");}
static bool prop(Env e,V o,const char*k,V v){
 if(!o||!v)return false;
 const napi_property_descriptor field={k,nullptr,nullptr,nullptr,nullptr,v,napi_enumerable,nullptr};
 return napi_define_properties(e,o,1,&field)==napi_ok;
}
template<size_t N> static bool args(Env e,Info i,V (&a)[N],size_t n){
 // 多读一项用于识别多余参数，目标和临时数组的上限必须同时成立。
 V tmp[10];if(n>N||n>=sizeof(tmp)/sizeof(*tmp))return false;
 size_t count=n+1;
 if(napi_get_cb_info(e,i,&count,tmp,nullptr,nullptr)!=napi_ok||count!=n)return false;
 memcpy(a,tmp,n*sizeof(V));return true;
}
template<size_t N> static bool text(Env e,V v,char (&b)[N]){
 size_t n=0,m=0;
 return napi_get_value_string_utf8(e,v,nullptr,0,&n)==napi_ok&&n&&n<N&&
   napi_get_value_string_utf8(e,v,b,N,&m)==napi_ok&&m==n&&strlen(b)==n;
}
static bool fdnum(Env e,V v,int& fd){
 double x;return napi_get_value_double(e,v,&x)==napi_ok&&x>=3&&x<=INT_MAX&&(fd=(int)x)==x;
}
static bool leaf(const char*x){
 return *x&&strcmp(x,".")&&strcmp(x,"..")&&!strchr(x,'/')&&strlen(x)<=NAME_MAX;
}
static bool user(){return getuid()>0&&getgid()>0&&getuid()==geteuid()&&getgid()==getegid();}
static bool ns(timespec a,long long& result){
 // 先在更宽类型计算，拒绝无效纳秒及有符号戳回绕。
 if(a.tv_nsec<0||a.tv_nsec>=1000000000L)return false;
 const __int128 value=(__int128)a.tv_sec*1000000000LL+a.tv_nsec;
 if(value<LLONG_MIN||value>LLONG_MAX)return false;
 result=(long long)value;return true;
}
static bool sameTime(timespec a,timespec b){
 long long x,y;return ns(a,x)&&ns(b,y)&&x==y;
}
static bool same(const S&a,const S&b){
 return a.st_dev==b.st_dev&&a.st_ino==b.st_ino&&sameTime(a.st_birthtimespec,b.st_birthtimespec)&&
   a.st_uid==b.st_uid&&a.st_gid==b.st_gid&&a.st_mode==b.st_mode;
}
static bool priv(const S&s,bool dir){
 return user()&&s.st_uid==getuid()&&s.st_gid==getgid()&&s.st_ino&&s.st_birthtimespec.tv_sec>0&&
  (dir?(S_ISDIR(s.st_mode)&&(s.st_mode&07777)==0700):
   (S_ISREG(s.st_mode)&&(s.st_mode&07777)==0600&&s.st_nlink==1));
}
static bool identity(const S&s,char (&b)[256]){
 long long birth;if(!ns(s.st_birthtimespec,birth))return false;
 int n=snprintf(b,sizeof b,"%u:%llu:%lld",(unsigned)s.st_dev,(unsigned long long)s.st_ino,birth);
 return n>=0&&(size_t)n<sizeof b;
}
static bool stamped(const S&s,const char *want){
 char x[256],b[512];long long mt,ct;
 if(!identity(s,x)||!ns(s.st_mtimespec,mt)||!ns(s.st_ctimespec,ct))return false;
 int n=snprintf(b,sizeof b,"%s:%u:%u:%u:%lld:%lld:%lld",x,s.st_uid,s.st_gid,(unsigned)s.st_mode,
          (long long)s.st_size,mt,ct);
 return n>=0&&(size_t)n<sizeof b&&priv(s,false)&&!strcmp(want,b);
}
static bool isAppBundleDir(const char* name){
 const size_t n=strlen(name);
 if(n<=4)return false;
 const char* e=name+n-4;
 return e[0]=='.'&&(e[1]=='a'||e[1]=='A')&&(e[2]=='p'||e[2]=='P')&&(e[3]=='p'||e[3]=='P');
}
// 不经字符串回退。每一层都从已经核过的父描述符相对打开。
static int walk(const char*p,bool restricted,S& s){
 if(!user()||p[0]!='/'||!p[1]||p[strlen(p)-1]=='/'||strstr(p,"//"))return -1;
 char path[PATH_MAX];if(strlcpy(path,p,sizeof path)>=sizeof path)return -1;
 const int opts=O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC;
 int fd=open("/",opts);if(fd<0)return -1;
 char *next=path+1,*part;
 bool inBundle=false;
 while((part=strsep(&next,"/"))){
  if(!restricted&&isAppBundleDir(part))inBundle=true;
  S t={},u={};int child=leaf(part)?openat(fd,part,opts):-1;
  bool sticky=part==path+9&&!strncmp(path+1,"private",7)&&!strcmp(part,"tmp");
  // 非私有路径仅对 .app 包外祖先放宽组写位 0020（兼容 /Applications 与外置卷 0775），
  // 严格拒绝所有人可写 0002；包自身（*.app）、包内目录与目标叶子继续禁止 0022。
  bool allowGroupWrite=!restricted&&next&&!inBundle;
  bool ok=child>=0&&fstat(child,&s)==0&&fstatat(fd,part,&t,AT_SYMLINK_NOFOLLOW)==0&&
    same(s,t)&&S_ISDIR(s.st_mode)&&s.st_ino&&(!s.st_uid||s.st_uid==getuid())&&
    (!(s.st_mode&(allowGroupWrite?0002:0022))||(sticky&&!s.st_uid&&(s.st_mode&S_ISVTX)))&&
    (next||!restricted||priv(s,true))&&fstat(child,&u)==0&&same(s,u);
  if(close(fd)||!ok){if(child>=0)close(child);return -1;}
  fd=child;
 }
 char resolved[PATH_MAX];S t={};
 if(!realpath(p,resolved)||strcmp(p,resolved)||lstat(p,&t)||!same(t,s)){close(fd);return -1;}
 return fd;
}
struct Dir {Env env;int fd;S opened;char path[PATH_MAX];};
static constexpr napi_type_tag kind={0xebefacac47f06b96ULL,0xad4472c3ca1433a0ULL};
static void finalize(Env,void*data,void*){Dir*d=(Dir*)data;if(d->fd>=0)close(d->fd);free(d);}
static Dir* handle(Env e,V v){
 bool ok=false;void *pv=nullptr;
 if(napi_check_object_type_tag(e,v,&kind,&ok)!=napi_ok||!ok||
    napi_get_value_external(e,v,&pv)!=napi_ok||!pv)return nullptr;
 Dir*d=(Dir*)pv;return d->env==e&&d->fd>=0?d:nullptr;
}
static bool live(Dir*d,int borrowed){
 S a={},b={},t={};
 if(!d||fstat(d->fd,&a)||!priv(a,true)||!same(a,d->opened)||fstat(borrowed,&b)||!same(a,b))return false;
 int other=walk(d->path,true,t);
 return other>=0&&close(other)==0&&same(a,t);
}
static V directory(Env e,Info i){
 V a[2];char p[PATH_MAX],id[256];bool restricted;S t={};
 if(!args(e,i,a,2)||!text(e,a[0],p)||napi_get_value_bool(e,a[1],&restricted)!=napi_ok)return fail(e,"目录参数");
 int fd=walk(p,restricted,t);if(fd<0||close(fd))return fail(e,"目录核验");
 return identity(t,id)?str(e,id):fail(e,"目录时间戳越界");
}
static V openDir(Env e,Info i){
 V a[2],v;char p[PATH_MAX];int df;
 if(!args(e,i,a,2)||!text(e,a[0],p)||!fdnum(e,a[1],df))return fail(e,"打开参数");
 Dir*d=(Dir*)calloc(1,sizeof(Dir));if(!d)return fail(e,"打开失败");
 d->env=e;strlcpy(d->path,p,sizeof d->path);d->fd=walk(p,true,d->opened);
 if(d->fd<0||!live(d,df)||napi_create_external(e,d,finalize,nullptr,&v)!=napi_ok){
   finalize(e,d,nullptr);return fail(e,"目录不符");
 }
 if(napi_type_tag_object(e,v,&kind)!=napi_ok){
  // external 已接管内存，先撤销描述符，避免失败后一直占用到下一轮回收。
  const int fd=d->fd;d->fd=-1;
  if(close(fd))return fail(e,"标签失败且关闭未确认");
  return fail(e,"句柄标签");
 }
 return v;
}
static V release(Env e,Info i){
 V a[1];Dir*d;
 if(!args(e,i,a,1)||!(d=handle(e,a[0])))return fail(e,"持有已失效");
 int fd=d->fd;d->fd=-1;
 if(close(fd))return fail(e,"目录关闭失败");
 return flag(e,true);
}
static bool matches(Dir*d,int df,int fd,const char*name,const char*want,S&t){
 S s={};return leaf(name)&&live(d,df)&&!fstat(fd,&t)&&stamped(t,want)&&
   !fstatat(d->fd,name,&s,AT_SYMLINK_NOFOLLOW)&&stamped(s,want);
}
static V mutate(Env e,Info i,int action){
 V a[7];Dir*d;char file[PATH_MAX],expected[512],dest[PATH_MAX],prior[512];
 int df,fd;S s={},u={},t={};napi_valuetype type;
 if(!args(e,i,a,action==2?7:5)||!(d=handle(e,a[0]))||!fdnum(e,a[1],df)||!fdnum(e,a[2],fd)||
    !text(e,a[3],file)||!text(e,a[action==2?5:4],expected)||!matches(d,df,fd,file,expected,s))
   return fail(e,"打开实体与目录项不符");
 if(!action)return flag(e,true);
 if(action==1){
  if(unlinkat(d->fd,file,0)||fstat(fd,&t)||!same(t,s)||t.st_nlink)return fail(e,"删除未核回");
 }else{
  if(!text(e,a[4],dest)||!leaf(dest)||!strcmp(file,dest)||napi_typeof(e,a[6],&type)!=napi_ok)
    return fail(e,"目标参数");
  // 要求无旧件时由内核执行排他发布，已有旧件时仍须持有调用方的写者排他。
  if(type==napi_null){
   if(renameatx_np(d->fd,file,d->fd,dest,RENAME_EXCL))
     return fail(e,errno==EEXIST?"排他目标冲突":"排他发布失败");
  }else if(!text(e,a[6],prior)||fstatat(d->fd,dest,&t,AT_SYMLINK_NOFOLLOW)||!stamped(t,prior)||
     !matches(d,df,fd,file,expected,s)||renameat(d->fd,file,d->fd,dest))
     return fail(e,"旧标记不符或替换失败");
  if(fstat(fd,&t)||!priv(t,false)||!same(t,s)||fstatat(d->fd,dest,&u,AT_SYMLINK_NOFOLLOW)||
     !same(t,u)||t.st_size!=s.st_size||!sameTime(t.st_mtimespec,s.st_mtimespec))return fail(e,"改名未核回");
 }
 if(fstatat(d->fd,file,&t,AT_SYMLINK_NOFOLLOW)!=-1||errno!=ENOENT||fsync(d->fd)||!live(d,df))
   return fail(e,"处置未确认");
 return flag(e,true);
}
static V verify(Env e,Info i){return mutate(e,i,0);}
static V removeFile(Env e,Info i){return mutate(e,i,1);}
static V publish(Env e,Info i){return mutate(e,i,2);}
// 仅返回比对结果，不把系统账户或真实用户路径传给脚本。改向即停在字面比较。
static bool standard(Env e,V info){
 @autoreleasepool {
 NSArray *paths=NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory,NSUserDomainMask,YES);
 CFArrayRef list=(CFArrayRef)paths;
 char actual[PATH_MAX]={},wanted[PATH_MAX]={},resolved[PATH_MAX]={};
 bool search=list&&CFArrayGetCount(list)==1&&CFStringGetFileSystemRepresentation(
    (CFStringRef)CFArrayGetValueAtIndex(list,0),actual,sizeof actual);
 struct passwd account={},*record=nullptr;
 char storage[16384];
 if(getpwuid_r(getuid(),&account,storage,sizeof storage,&record)!=0)record=nullptr;
 bool found=record&&record->pw_uid==getuid()&&record->pw_gid==getgid()&&record->pw_dir&&*record->pw_dir=='/';
 const char*home=getenv("HOME");
 bool envok=found&&(!home||!strcmp(home,record->pw_dir))&&!getenv("CFFIXED_USER_HOME")&&
   !getenv("SHIYE_ORDER_ROOT")&&!getenv("XDG_CONFIG_HOME");
 int n=found&&search?snprintf(wanted,sizeof wanted,"%s/Library/Application Support",record->pw_dir):-1;
 bool match=n>=0&&(size_t)n<sizeof wanted&&!strcmp(wanted,actual);
 bool ok=user()&&envok&&match&&realpath(actual,resolved)&&!strcmp(actual,resolved);
 if(!info)return ok;
 return prop(e,info,"searched",flag(e,search))&&prop(e,info,"account",flag(e,found))&&
   prop(e,info,"homeOK",flag(e,envok))&&prop(e,info,"same",flag(e,match))&&prop(e,info,"accepted",flag(e,ok));
 }
}
static V systemPath(Env e,Info){V v=map(e);return v&&standard(e,v)?seal(e,v):fail(e,"路径结果");}
static SecRequirementRef policy(const char *name){
 char req[512];SecRequirementRef r=nullptr;
 if(name){int n=snprintf(req,sizeof req,"anchor apple generic and identifier \"%s\" and certificate leaf[subject.OU] = \"%s\"",name,team);if(n<0||(size_t)n>=sizeof req)return nullptr;}
 else strlcpy(req,"anchor apple",sizeof req);
 CFStringRef s=CFStringCreateWithCString(nullptr,req,kCFStringEncodingUTF8);
 if(s){if(SecRequirementCreateWithString(s,kSecCSDefaultFlags,&r))r=nullptr;CFRelease(s);}
 return r;
}
static bool dynamicCheck(Env e,V info){
 SecCodeRef code=nullptr;SecRequirementRef r=policy("local.shiye.desktop");
 OSStatus load=SecCodeCopySelf(kSecCSDefaultFlags,&code);
 OSStatus result=(!load&&code&&r)?SecCodeCheckValidity(code,kSecCSDefaultFlags,r):errSecParam;
 bool ok=!load&&!result&&strcmp(team,"XXXXXXXXXX");
 if(info)ok=prop(e,info,"copy",num(e,load))&&prop(e,info,"policy",flag(e,r!=nullptr))&&
  prop(e,info,"check",num(e,result))&&prop(e,info,"accepted",flag(e,ok));
 if(r)CFRelease(r);
 if(code)CFRelease(code);
 return ok;
}
static bool staticCheck(Env e,V info,const char*path,const char*name){
 SecStaticCodeRef code=nullptr;
 SecRequirementRef r=policy(name);
 CFURLRef url=CFURLCreateFromFileSystemRepresentation(nullptr,(const UInt8*)path,strlen(path),false);
 OSStatus load=url?SecStaticCodeCreateWithPath(url,kSecCSDefaultFlags,&code):errSecParam;
 const SecCSFlags flags=kSecCSStrictValidate|kSecCSCheckAllArchitectures|kSecCSNoNetworkAccess;
 OSStatus result=(!load&&code&&r)?SecStaticCodeCheckValidity(code,flags,r):errSecParam;
 bool ok=!load&&!result&&(!name||strcmp(team,"XXXXXXXXXX"));
 if(info)ok=prop(e,info,"create",num(e,load))&&prop(e,info,"policy",flag(e,r!=nullptr))&&
  prop(e,info,"check",num(e,result))&&prop(e,info,"accepted",flag(e,ok));
 if(r)CFRelease(r);
 if(code)CFRelease(code);
 if(url)CFRelease(url);
 return ok;
}
static V self(Env e,Info){V v=map(e);return v&&dynamicCheck(e,v)?seal(e,v):fail(e,"进程结果");}
static V inspectCode(Env e,Info i){
 V a[2];char p[PATH_MAX],role[32],resolved[PATH_MAX];
 if(!args(e,i,a,2)||!text(e,a[0],p)||!text(e,a[1],role)||p[0]!='/'||!realpath(p,resolved)||strcmp(p,resolved))
    return fail(e,"非规范签名路径");
 const char*name=nullptr;
 if(!strcmp(role,"app"))name="local.shiye.desktop";
 else if(!strcmp(role,"publish"))name="local.shiye.desktop.publish";
 else if(!strcmp(role,"recognize"))name="local.shiye.desktop.recognize";
 else if(!strcmp(role,"native"))name="local.shiye.desktop.order-native";
 else if(strcmp(role,"apple"))return fail(e,"签名职责");
 V v=map(e);return v&&staticCheck(e,v,p,name)?seal(e,v):fail(e,"签名结果");
}
static V attest(Env e,Info){
 if(!dynamicCheck(e,nullptr)||!standard(e,nullptr))return fail(e,"发行身份未核准");
 return flag(e,true);
}
// 系统框架抛出的 Objective-C 异常不得穿透宿主边界，也不向 JS 泄露系统异常正文。
template<napi_callback fn> static V boundary(Env e,Info i){
 @try{return fn(e,i);}
 @catch(id){return fail(e,"系统框架异常");}
}
NAPI_MODULE_INIT(){
 const napi_property_descriptor properties[]={
#define ENTRY(x,y) {x,nullptr,boundary<y>,nullptr,nullptr,nullptr,napi_default,nullptr}
  ENTRY("directory",directory),ENTRY("openDir",openDir),ENTRY("release",release),
  ENTRY("verifyHeld",verify),ENTRY("unlinkHeld",removeFile),ENTRY("publishHeld",publish),
  ENTRY("systemPath",systemPath),ENTRY("self",self),ENTRY("code",inspectCode),ENTRY("attest",attest)
#undef ENTRY
 };
 if(napi_define_properties(env,exports,sizeof properties/sizeof *properties,properties)!=napi_ok)return fail(env,"初始化失败");
 return prop(env,exports,"abi",num(env,8))?seal(env,exports):fail(env,"接口版本");
}
