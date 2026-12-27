#include <sys/mount.h>
#include <CommonCrypto/CommonDigest.h>
#include <sys/quota.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/clonefile.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <poll.h>
#include <time.h>
#include <sys/acl.h>
#include <sys/socket.h>
#import <Foundation/Foundation.h>

// f_bavail 只描述普通用户可用的文件系统块。另查用户和新文件继承组的配额，查询失败绝不按无限额处理。
static int hfsQuota(int fd,const struct statfs *v,uint64_t *left) {
  struct stat dir,mount;
  if(fstat(fd,&dir)||stat(v->f_mntonname,&mount)||dir.st_dev!=mount.st_dev)return -1;
  left[USRQUOTA]=left[GRPQUOTA]=UINT64_MAX;
  int active=0;
  for(int type=USRQUOTA;type<=GRPQUOTA;type++){
    int enabled=-1;
    int id=type==USRQUOTA?geteuid():dir.st_gid;
    // Darwin 的主命令常量已在高字节，低字节携带用户或组类型。
    if(quotactl(v->f_mntonname,Q_QUOTASTAT|type,id,(caddr_t)&enabled)||enabled<0)return -1;
    if(!enabled)continue;
    active=1;
    struct dqblk q={0};
    if(quotactl(v->f_mntonname,Q_GETQUOTA|type,id,(caddr_t)&q)||
       q.dqb_id!=(uint32_t)id||q.dqb_ihardlimit||q.dqb_isoftlimit)return -1;
    // 不借用软限额宽限期。独立的文件数限制无法从字节峰值证明，保守停止。
    uint64_t cap=q.dqb_bhardlimit;
    if(q.dqb_bsoftlimit&&(!cap||cap>q.dqb_bsoftlimit))cap=q.dqb_bsoftlimit;
    if(cap){
      uint64_t remaining=cap>q.dqb_curbytes?cap-q.dqb_curbytes:0;
      left[type]=remaining;
    }
  }
  if(!active&&(v->f_flags&MNT_QUOTA))return -1;
  return active;
}

// 预算在持锁进程里重新读取。两个卷共享容器时池下限已经包含对方的新增占用。
static int budget(int fd,unsigned long long need,unsigned long long pool) {
  struct statfs v;
  if(fstatfs(fd,&v))return 0;
  if(!strcmp(v.f_fstypename,"hfs")){
    uint64_t left[2];
    if(hfsQuota(fd,&v,left)<0)return -1;
    // HFS+ 没有共享容器，第三项传入本目录所属组的同期下限。
    if(left[USRQUOTA]<need||left[GRPQUOTA]<pool)return 0;
  }else if(!strcmp(v.f_fstypename,"apfs")){
    @autoreleasepool {
      NSTask *task=[NSTask new];
      task.launchPath=@"/usr/sbin/diskutil";
      task.arguments=@[@"apfs",@"list",@"-plist"];
      NSPipe *pipe=[NSPipe pipe];
      task.standardOutput=pipe;
      if(![task launchAndReturnError:NULL])return 0;
      NSData *data=[pipe.fileHandleForReading readDataToEndOfFile];
      [task waitUntilExit];
      if(task.terminationStatus)return 0;
      NSDictionary *list=[NSPropertyListSerialization propertyListWithData:data options:0 format:NULL error:NULL];
      NSString *device=[[NSString stringWithUTF8String:v.f_mntfromname] lastPathComponent];
      int found=0;
      for(NSDictionary *container in list[@"Containers"]){
        for(NSDictionary *volume in container[@"Volumes"]){
          if(![volume[@"DeviceIdentifier"] isEqual:device])continue;
          NSNumber *quota=volume[@"CapacityQuota"],*used=volume[@"CapacityInUse"],*free=container[@"CapacityFree"];
          if(!quota||!used||!free||free.unsignedLongLongValue<pool||
             (quota.unsignedLongLongValue&&quota.unsignedLongLongValue<used.unsignedLongLongValue+need))return 0;
          found++;
        }
      }
      if(found!=1)return 0;
    }
  }
  return !fstatfs(fd,&v)&&v.f_bavail*v.f_bsize>=need;
}


// 固定实际目录，不允许中途换成链接或硬链接。
static int checked(const char *path, const char *ino, int dir) {
  int fd=open(path,O_RDONLY|O_NOFOLLOW_ANY|(dir?O_DIRECTORY:0));
  struct stat s;
  if(fd<0||fstat(fd,&s)||s.st_ino!=strtoull(ino,NULL,10)||s.st_uid!=getuid()||
     (!S_ISDIR(s.st_mode)&&(!S_ISREG(s.st_mode)||s.st_nlink!=1)))exit(70);
  return fd;
}
// 独立管道内逐条计数，复制中的进度和终答必须属于同一请求。
static const char *sessionId;
static unsigned long long sequence;
static void reply(const char *text) {
  if(printf("%s:%llu %s\n",sessionId,sequence,text)<0||fflush(stdout))exit(107);
}
static int trusted(int fd) {
  struct statfs vol;
  return !fstatfs(fd,&vol)&&(!strcmp(vol.f_fstypename,"apfs")||!strcmp(vol.f_fstypename,"hfs"))&&
    !(vol.f_flags&(MNT_IGNORE_OWNERSHIP|MNT_RDONLY))&&(vol.f_flags&MNT_LOCAL);
}
// 锁和写入在同一进程。逐条请求只接受本次新建的对象，不复用无法证明来源的同名目录。
static pid_t caller;
static const char *parentPath,*profilePath;
static NSMutableDictionary *created;
static int alive(void){
  struct pollfd input={STDIN_FILENO,POLLHUP,0};
  return getppid()==caller&&caller>1&&poll(&input,1,0)>=0&&!(input.revents&(POLLERR|POLLHUP|POLLNVAL));
}
static int samePath(int fd,const char *path){
  struct stat a,b;
  int other=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY);
  if(other<0)return 0;
  int match=!fstat(fd,&a)&&!fstat(other,&b)&&a.st_dev==b.st_dev&&a.st_ino==b.st_ino&&a.st_uid==getuid();
  close(other);
  return match;
}
static gid_t parentGroup,profileGroup;
static int roots(int parent,int profile){
  struct stat s;
  return !fstat(parent,&s)&&s.st_gid==parentGroup&&!fstat(profile,&s)&&s.st_gid==profileGroup&&alive()&&samePath(profile,profilePath)&&samePath(parent,parentPath)&&!fstat(parent,&s)&&!(s.st_mode&077);
}
static NSString *objectId(int fd){
  struct stat s;
  if(fd<0||fstat(fd,&s)||s.st_uid!=getuid()||(s.st_mode&077)||
     (!S_ISDIR(s.st_mode)&&(!S_ISREG(s.st_mode)||s.st_nlink!=1)))return nil;
  return [NSString stringWithFormat:@"%d:%llu:%lld:%ld",s.st_dev,s.st_ino,(long long)s.st_birthtimespec.tv_sec,s.st_birthtimespec.tv_nsec];
}
static int transfer(int from,int to){
  char buf[131072];
  unsigned long long total=0;
  uint64_t last=clock_gettime_nsec_np(CLOCK_MONOTONIC);
  ssize_t n;
  while((n=read(from,buf,sizeof(buf)))>0){
    for(ssize_t i=0;i<n;){
      if(!alive())return 0;
      ssize_t sent=write(to,buf+i,n-i);
      if(sent<=0)return 0;
      i+=sent;
      total+=sent;
      // 只在实际写入后采样，空心跳不能掩盖复制停滞。
      uint64_t now=clock_gettime_nsec_np(CLOCK_MONOTONIC);
      if(now-last>=1000000000ULL){
        char info[64];
        snprintf(info,sizeof(info),"progress %llu",total);
        reply(info);
        last=now;
      }
    }
  }
  return n==0;
}
static int mutate(int parent,int profile,NSString *op,size_t count){
  @autoreleasepool {
    NSMutableData *raw=[NSMutableData dataWithLength:count];
    if(fread(raw.mutableBytes,1,count,stdin)!=count||!roots(parent,profile))return 87;
    NSDictionary *args=[NSJSONSerialization JSONObjectWithData:raw options:0 error:NULL];
    NSString *path=args[@"path"];
    if(!path.length||path.isAbsolutePath||[path.pathComponents containsObject:@".."]||
       [path.pathComponents containsObject:@"."]||(![path hasPrefix:@".stage-"]&&![path hasPrefix:@"snapshot-"]))return 88;
    NSString *dir=path.stringByDeletingLastPathComponent;
    const char *name=path.lastPathComponent.fileSystemRepresentation;
    int base=dir.length?openat(parent,dir.fileSystemRepresentation,O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY):dup(parent);
    if(base<0||(dir.length&&![created[dir] isEqual:objectId(base)]))return 89;
    int fd=-1;
    if([op isEqual:@"flush"]||[op isEqual:@"seal"]){
      fd=openat(base,name,O_RDONLY|O_NOFOLLOW_ANY);
      struct stat s;
      if(![created[path] isEqual:objectId(fd)]||fstat(fd,&s)||s.st_ino!=[args[@"ino"] longLongValue]||!alive())return 90;
      if([op isEqual:@"seal"]&&fchflags(fd,s.st_flags|UF_IMMUTABLE))return 91;
      if(fsync(fd)||fsync(base))return 92;
    }else{
      if(created[path]||!alive())return 93;
      if([op isEqual:@"mkdir"]){
        if(mkdirat(base,name,0700))return 94;
        fd=openat(base,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY);
      }else if([op isEqual:@"manifest"]){
        NSData *bytes=[args[@"data"] dataUsingEncoding:NSUTF8StringEncoding];
        fd=openat(base,name,O_EXCL|O_WRONLY|O_CREAT|O_NOFOLLOW,0600);
        if(fd<0||!bytes||write(fd,bytes.bytes,bytes.length)!=(ssize_t)bytes.length||!alive()||fsync(fd))return 95;
      }else{
        // 源文件由同一只读句柄执行克隆或复制，外部替换不能将写入重定向到已有文件。
        int source=open([args[@"from"] fileSystemRepresentation],O_RDONLY|O_NOFOLLOW_ANY);
        struct stat st;
        if(source<0||fstat(source,&st)||!S_ISREG(st.st_mode)||st.st_nlink!=1||
           !(st.st_flags&UF_IMMUTABLE)||st.st_uid!=getuid()||
           st.st_ino!=[args[@"ino"] longLongValue]||!alive())return 96;
        if([op isEqual:@"clone"]){
          if(fclonefileat(source,base,name,0)){
            int err=errno;
            if(err!=EXDEV&&err!=ENOTSUP&&err!=EOPNOTSUPP)return 97;
            close(source);close(base);char info[64];snprintf(info,sizeof(info),"unsupported %d",err);reply(info);return 0;
          }
          fd=openat(base,name,O_RDONLY|O_NOFOLLOW_ANY);
          if(!alive()||!objectId(fd))return 98;
        }else if([op isEqual:@"copy"]){
          fd=openat(base,name,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
          if(fd<0||!transfer(source,fd))return 99;
        }else return 100;
        close(source);
      }
      NSString *key=objectId(fd);
      if(!key||!alive())return 101;
      created[path]=key;
    }
    if(close(fd)||close(base))return 102;
    reply("done");
    return 0;
  }
}
// 名称用于校验，改名源则按固定卷号和对象号解析。拒绝不支持该解析方式的卷，绝不回退按名称发布。
static int publishTree(int parent,int profile,const char *from,const char *to,
                       unsigned long long wrapper,unsigned long long root,
                       unsigned long long t,unsigned long long l,unsigned long long tp,unsigned long long lp){
  int stage=openat(parent,from,O_DIRECTORY|O_NOFOLLOW_ANY|O_RDONLY);
  int library=openat(stage,"library",O_DIRECTORY|O_NOFOLLOW_ANY|O_RDONLY);
  struct stat s,inner,current;
  NSString *path=[NSString stringWithUTF8String:from];
  if(![created[path] isEqual:objectId(stage)]||
     ![created[[path stringByAppendingPathComponent:@"library"]] isEqual:objectId(library)]||
     fstat(stage,&s)||s.st_ino!=wrapper||!(s.st_flags&UF_IMMUTABLE)||
     fstat(library,&inner)||inner.st_ino!=root||!(inner.st_flags&UF_IMMUTABLE))return 73;
  char object[128];
  snprintf(object,sizeof(object),"/.vol/%u/%llu",(unsigned)s.st_dev,s.st_ino);
  // 组改变会使此前分摊失效，不能拿旧组下限批准新组写入。
  if(!roots(parent,profile))return 86;
  int logs=budget(profile,l,lp),target=budget(parent,t,tp);
  if(logs<0||target<0){reply("unknown-hfs");return 85;}
  if(!logs||!target){reply("insufficient");return 85;}
  // 较慢的容量探测期间暂存外层也不可改名。撤保护后只用已核验的对象号和目标目录句柄。
  if(!roots(parent,profile)||fstatat(parent,from,&current,AT_SYMLINK_NOFOLLOW)||
     current.st_dev!=s.st_dev||current.st_ino!=wrapper||!(current.st_flags&UF_IMMUTABLE)||
     current.st_ctimespec.tv_sec!=s.st_ctimespec.tv_sec||current.st_ctimespec.tv_nsec!=s.st_ctimespec.tv_nsec||
     fstatat(stage,"library",&current,AT_SYMLINK_NOFOLLOW)||current.st_ino!=root||current.st_dev!=inner.st_dev||
     !(current.st_flags&UF_IMMUTABLE)||!samePath(stage,object))return 103;
  if(fchflags(stage,s.st_flags&~UF_IMMUTABLE)||!roots(parent,profile)||
     fstatat(parent,from,&current,AT_SYMLINK_NOFOLLOW)||current.st_ino!=wrapper||current.st_dev!=s.st_dev||
     !alive()||renameatx_np(AT_FDCWD,object,parent,to,RENAME_EXCL|RENAME_NOFOLLOW_ANY)||
     fsync(parent)||close(library)||close(stage))return 74;
  reply("published");
  return 0;
}

// 固定卷、文件号、长度及两个纳秒时间。相同内容也不能替代准备阶段读过的对象。
static int registryStat(const struct stat *s,const char *expected){
  char id[160];
  snprintf(id,sizeof(id),"%u:%llu:%lld:%lld:%lld",(unsigned)s->st_dev,s->st_ino,s->st_size,
           (long long)s->st_mtimespec.tv_sec*1000000000+s->st_mtimespec.tv_nsec,
           (long long)s->st_ctimespec.tv_sec*1000000000+s->st_ctimespec.tv_nsec);
  return S_ISREG(s->st_mode)&&s->st_nlink==1&&s->st_uid==getuid()&&!(s->st_mode&077)&&!strcmp(id,expected);
}
static int registryGuard(int parent,int profile,const char *guard,int *prior){
  char id[37],wrapper[128],root[128],expected[160],digest[65],path[96];
  if(sscanf(guard,"%36[0-9a-f-] %127s %127s %159s %64s",id,wrapper,root,expected,digest)!=5||strlen(id)!=36)return 0;
  snprintf(path,sizeof(path),"Shiye-%s",id);
  int outer=openat(parent,path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY);
  int inner=openat(outer,"library",O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY);
  struct stat s;
  int ok=1;
  for(int i=0;i<2;i++){
    char key[128];
    if(fstat(i?inner:outer,&s)||s.st_uid!=getuid()||(s.st_mode&077)){ok=0;break;}
    snprintf(key,sizeof(key),"%u:%llu:%lld",(unsigned)s.st_dev,s.st_ino,
      (long long)s.st_birthtimespec.tv_sec*1000000000+s.st_birthtimespec.tv_nsec);
    if(strcmp(key,i?root:wrapper))ok=0;
  }
  if(inner>=0)close(inner);
  if(outer>=0)close(outer);
  if(!ok||!roots(parent,profile))return 0;
  *prior=-1;
  const char *file="location-v2.json";
  if(!strcmp(expected,"absent"))
    return !strcmp(digest,"-")&&fstatat(profile,file,&s,AT_SYMLINK_NOFOLLOW)<0&&errno==ENOENT;
  int fd=openat(profile,file,O_RDONLY|O_NOFOLLOW_ANY|O_NONBLOCK);
  if(fd<0||flock(fd,LOCK_EX|LOCK_NB)||fstat(fd,&s)||!registryStat(&s,expected))return 0;
  CC_SHA256_CTX hash;
  unsigned char block[65536],bytes[CC_SHA256_DIGEST_LENGTH];
  char hex[65];
  ssize_t n;
  CC_SHA256_Init(&hash);
  while((n=read(fd,block,sizeof(block)))>0)CC_SHA256_Update(&hash,block,(CC_LONG)n);
  CC_SHA256_Final(bytes,&hash);
  for(int i=0;i<CC_SHA256_DIGEST_LENGTH;i++)snprintf(hex+2*i,3,"%02x",bytes[i]);
  if(n<0||strcmp(hex,digest)||!roots(parent,profile)||fstatat(profile,file,&s,AT_SYMLINK_NOFOLLOW)||!registryStat(&s,expected))return 0;
  *prior=fd;
  return 1;
}

// 日志先写独占临时件再发布。即使持锁方被杀，也不会留下半份正式凭据。
static int save(int parent,int profile,const char *file,size_t size,const char *guard) {
  char tmp[96],buf[65536];
  int registry=!strcmp(file,"location-v2.json");
  if(!registry&&(strspn(file,"abcdef0123456789-")!=36||
    (strcmp(file+36,".source")&&strcmp(file+36,".prepared")&&strcmp(file+36,".intent")&&
     strcmp(file+36,".retired")&&strcmp(file+36,".unseal"))))return 78;
  snprintf(tmp,sizeof(tmp),".%s.%08x.tmp",file,arc4random());
  int fd=openat(profile,tmp,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
  if(fd<0)return 79;
  while(size){
    size_t len=size>sizeof(buf)?sizeof(buf):size;
    if(fread(buf,1,len,stdin)!=len||!alive()||write(fd,buf,len)!=(ssize_t)len)return 80;
    size-=len;
  }
  struct stat fresh,current,old;
  if(!alive()||fsync(fd)||fstat(fd,&fresh)||close(fd)||!alive())return 81;
  int prior=-1;
  if(registry&&!registryGuard(parent,profile,guard,&prior)){reply("conflict");return 106;}
  // 首次登记禁止覆盖。更新时用交换保留旧件，复核两侧后才移除本次确认过的旧件。
  if(fstatat(profile,tmp,&current,AT_SYMLINK_NOFOLLOW)||current.st_ino!=fresh.st_ino||
     !alive()||renameatx_np(profile,tmp,profile,file,prior<0?RENAME_EXCL:RENAME_SWAP)||fsync(profile))return 81;
  if(prior>=0){
    if(fstat(prior,&old)||fstatat(profile,tmp,&current,AT_SYMLINK_NOFOLLOW)||current.st_ino!=old.st_ino||
       current.st_dev!=old.st_dev||fstatat(profile,file,&current,AT_SYMLINK_NOFOLLOW)||
       current.st_ino!=fresh.st_ino||!roots(parent,profile)||unlinkat(profile,tmp,0)||fsync(profile))return 107;
    close(prior);
  }
  return 0;
}
static int locked(int parent,int profile) {
  if(!trusted(parent)||!trusted(profile))return 71;
  if(flock(profile,LOCK_EX|LOCK_NB)||flock(parent,LOCK_EX|LOCK_NB))return 72;
  struct stat a,b;
  if(fstat(parent,&a)||fstat(profile,&b))return 71;
  parentGroup=a.st_gid;profileGroup=b.st_gid;
  created=[NSMutableDictionary new];
  reply("locked");
  char line[PATH_MAX+200],id[37],from[64],to[64],file[80];
  while(fgets(line,sizeof(line),stdin)){
    sequence++;
    struct stat s;
    unsigned long long wrapper,root,t,l,tp,lp;
    size_t size;
    int pos=0;
    if(!strchr(line,'\n'))return 64;
    line[strcspn(line,"\n")]=0;
    // 在解析命令或读取负载前拒绝跨会话和重复请求，不让过期指令获得写权。
    char tag[64],*end=strrchr(line,'\t');
    snprintf(tag,sizeof(tag),"%s:%llu",sessionId,sequence);
    if(!end||strcmp(end+1,tag))return 108;
    *end=0;
    if(!roots(parent,profile))return 86;
    char op[18];
    if(sscanf(line,"%17s %zu",op,&size)==2&&
       (!strcmp(op,"mkdir")||!strcmp(op,"copy")||!strcmp(op,"clone")||!strcmp(op,"flush")||!strcmp(op,"manifest")||!strcmp(op,"seal"))){
      int result=mutate(parent,profile,[NSString stringWithUTF8String:op],size);
      if(result)return result;
    }else if(sscanf(line,"save %79s %zu %n",file,&size,&pos)==2){
      int result=save(parent,profile,file,size,line+pos);
      if(result)return result;
      reply("saved");
    }else if(sscanf(line,"publish %36[0-9a-f-] %llu %llu %llu %llu %llu %llu",id,&wrapper,&root,&t,&l,&tp,&lp)==7&&strlen(id)==36){
      snprintf(from,sizeof(from),".stage-%s",id);
      snprintf(to,sizeof(to),"Shiye-%s",id);
      int result=publishTree(parent,profile,from,to,wrapper,root,t,l,tp,lp);
      if(result)return result;
    }else if(sscanf(line,"release %36[0-9a-f-] %llu %n",id,&root,&pos)==2&&pos&&strlen(id)==36){
      // 只解封本事务目标下的指定对象。进程死亡就不可能继续执行后续指令。
      char path[PATH_MAX];const char *name=line+pos;
      if(!*name||*name=='/'||strstr(name,"../")||!strcmp(name,"..")||(!strcmp(name+((strlen(name)>3)?strlen(name)-3:0),"/.."))||
         snprintf(path,sizeof(path),"Shiye-%s/library/%s",id,name)>=(int)sizeof(path))return 82;
      int fd=openat(parent,path,O_RDONLY|O_NOFOLLOW_ANY);
      if(fd<0||fstat(fd,&s)||s.st_ino!=root||s.st_uid!=getuid()||(s.st_mode&077)||
        (!S_ISDIR(s.st_mode)&&(!S_ISREG(s.st_mode)||s.st_nlink!=1))||
        !alive()||fchflags(fd,s.st_flags&~UF_IMMUTABLE)||fsync(fd)||close(fd))return 83;
      reply("released");
    }else if(sscanf(line,"activate %36[0-9a-f-] %llu %n",id,&root,&pos)==2&&strlen(id)==36){
      int prior=-1;
      if(!registryGuard(parent,profile,line+pos,&prior)||prior<0){reply("conflict");return 106;}
      snprintf(from,sizeof(from),"%s.intent",id);
      snprintf(to,sizeof(to),"%s.activated",id);
      if(fstatat(profile,from,&s,AT_SYMLINK_NOFOLLOW)||s.st_ino!=root||
         !alive()||renameatx_np(profile,from,profile,to,RENAME_EXCL)||fsync(profile))return 84;
      close(prior);
      reply("activated");
    }else return 64;
  }
  return 0;
}
// 询问前的保护不能被当成删除授权。命令、前缀、内容和独占落点必须成套匹配。
static int requestIdentity(const struct stat *s,const char *expected){
  char tag[128];
  snprintf(tag,sizeof tag,"%llu:%llu:%lld%09ld",(unsigned long long)s->st_dev,
    (unsigned long long)s->st_ino,(long long)s->st_birthtimespec.tv_sec,s->st_birthtimespec.tv_nsec);
  return s->st_uid==getuid()&&!strcmp(tag,expected);
}
enum requestKind { Clear, Guard, Cancel };
static int publishRequest(enum requestKind kind,const char *path,const char *folder,const char *name,const char *file){
  const char *leaf=strrchr(path,'/');
  const char *dest=kind==Cancel?"cancel.pending":kind==Guard?"guard.pending":"clear.pending";
  if(!leaf||strncmp(leaf+1,"index-",6)||strlen(leaf+7)!=64||
     strspn(leaf+7,"0123456789abcdef")!=64)return 64;
  if(kind==Cancel){if(strcmp(name,"guard.pending"))return 64;}
  else if(strlen(name)!=46||strncmp(name,kind==Guard?"guard-":"clear-",6)||
     strspn(name+6,"0123456789abcdef-")!=36||strcmp(name+42,".tmp"))return 64;
  int dir=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY);
  struct stat s;
  if(dir<0||fstat(dir,&s)||!requestIdentity(&s,folder)||(s.st_mode&0777)!=0700)return 70;
  int fd=openat(dir,name,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  char bytes[74];
  if(fd<0||fstat(fd,&s)||!S_ISREG(s.st_mode)||s.st_nlink!=1||(s.st_mode&07777)!=0600||
     !requestIdentity(&s,file)||read(fd,bytes,sizeof bytes)!=73||
     memcmp(bytes,kind==Clear?"clearing:":"question:",9)||memcmp(bytes+9,leaf+7,64)||!samePath(dir,path)||
     fstatat(dir,name,&s,AT_SYMLINK_NOFOLLOW)||!requestIdentity(&s,file)||s.st_nlink!=1||
     renameatx_np(dir,name,dir,dest,RENAME_EXCL|RENAME_NOFOLLOW_ANY)||fsync(dir))return 81;
  return 0;
}

// 只接受内核身份的规范十进制原文，避免截断、符号或尾随字符被当成同一对象。
static int configNumber(unsigned long long value,const char *text){
  char decimal[32];
  int n=snprintf(decimal,sizeof decimal,"%llu",value);
  return n>0&&n<(int)sizeof decimal&&!strcmp(decimal,text);
}
static int configPrivate(int fd,const char *path,struct stat *s){
  char actual[PATH_MAX];
  if(fstat(fd,s)||!S_ISDIR(s->st_mode)||s->st_uid!=getuid()||(s->st_mode&07777)!=0700||
     !trusted(fd)||fcntl(fd,F_GETPATH,actual)<0||strcmp(actual,path))return 0;
  // 权限位不能排除额外授权。仅接受有效目录上明确没有扩展 ACL 的结果。
  errno=0;
  acl_t acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);
  if(acl){acl_free(acl);return 0;}
  return errno==ENOENT;
}
static int configMatch(char **v,struct stat *mapped){
  // 先查继承位，防止缺映射时独开核身意外复用 3。核身引用绝不参与加锁。
  int flags=fcntl(3,F_GETFL);
  if(flags<0||(flags&O_ACCMODE)!=O_RDONLY||(flags&O_EVTONLY)||
     !configPrivate(3,v[2],mapped)||!configNumber(mapped->st_dev,v[3])||
     !configNumber(mapped->st_ino,v[4]))return 0;
  int fd=open(v[2],O_RDONLY|O_DIRECTORY|O_NOFOLLOW_ANY|O_CLOEXEC);
  if(fd<0)return 0;
  struct stat path;
  char canonical[PATH_MAX];
  int match=configPrivate(fd,v[2],&path)&&path.st_dev==mapped->st_dev&&
    path.st_ino==mapped->st_ino&&path.st_gid==mapped->st_gid&&
    realpath(v[2],canonical)&&!strcmp(canonical,v[2]);
  return close(fd)==0&&match;
}
static int configLockV1(int n,char **v){
  if(n!=6||v[2][0]!='/'||!v[2][1]||strlen(v[2])>=PATH_MAX||
     strlen(v[5])!=32||strspn(v[5],"0123456789abcdef")!=32)return 64;
  // 仅通过本地私有管道回执，不向重定向的常规文件写入。
  struct stat out,before,after;
  struct sockaddr_storage addr;
  socklen_t len=sizeof addr;
  if(!getuid()||getuid()!=geteuid()||getgid()!=getegid()||fstat(STDOUT_FILENO,&out)||
     !(S_ISFIFO(out.st_mode)||(S_ISSOCK(out.st_mode)&&
       !getsockname(STDOUT_FILENO,(struct sockaddr *)&addr,&len)&&addr.ss_family==AF_UNIX))||
     !configMatch(v,&before))return 70;
  // 父端保留同一打开引用。即使回执失败也不能主动解锁，否则父端持有期失效。
  int rc=flock(3,LOCK_EX|LOCK_NB);
  int err=rc==0?0:errno;
  if(!configMatch(v,&after)||after.st_gid!=before.st_gid)return 70;
  if(rc!=0&&!(rc==-1&&err==EWOULDBLOCK))return 71;
  char frame[128];
  int count=snprintf(frame,sizeof frame,"config-lock-v1 %s %s %s %s\n",
    v[5],v[3],v[4],rc==0?"locked":"busy");
  if(count<1||count>=(int)sizeof frame||write(STDOUT_FILENO,frame,(size_t)count)!=count)return 74;
  return rc==0?0:75;
}
int main(int n,char **v) {
  if(n>1&&!strcmp(v[1],"config-lock-v1"))return configLockV1(n,v);
  if(n==6&&!strcmp(v[1],"clear-request"))return publishRequest(Clear,v[2],v[3],v[4],v[5]);
  if(n==6&&!strcmp(v[1],"guard-request"))return publishRequest(Guard,v[2],v[3],v[4],v[5]);
  if(n==6&&!strcmp(v[1],"cancel-request"))return publishRequest(Cancel,v[2],v[3],v[4],v[5]);
  if(n<4)return 64;
  caller=getppid();parentPath=v[2];profilePath=n==7?v[4]:NULL;
  sessionId=n==7?v[6]:NULL;
  if(!strcmp(v[1],"hold")&&n==7&&strlen(sessionId)==36)
    @autoreleasepool{return locked(checked(v[2],v[3],1),checked(v[4],v[5],1));}
  if(n!=4)return 64;
  int fd=checked(v[2],v[3],0);
  struct stat s;
  if(fstat(fd,&s))return 75;
  if(!strcmp(v[1],"quota")){
    struct statfs vol;
    uint64_t left[2];
    if(!S_ISDIR(s.st_mode)||!trusted(fd)||fstatfs(fd,&vol)||strcmp(vol.f_fstypename,"hfs"))return 104;
    int active=hfsQuota(fd,&vol,left);
    if(active<0)return 105;
    if(!active)puts("off");
    else if(left[GRPQUOTA]!=UINT64_MAX)printf("%llu:%llu:%u\n",left[USRQUOTA],left[GRPQUOTA],s.st_gid);
    else if(left[USRQUOTA]==UINT64_MAX)puts("unlimited");
    else printf("%llu\n",(unsigned long long)left[USRQUOTA]);
    return 0;
  }
  if(!strcmp(v[1],"state")){
    printf("%d %lld.%09ld\n",!!(s.st_flags&UF_IMMUTABLE),(long long)s.st_ctimespec.tv_sec,s.st_ctimespec.tv_nsec);
    return 0;
  }
  if(!strcmp(v[1],"check"))return (s.st_flags&UF_IMMUTABLE)?0:76;
  return 64;
}
