#include <sys/mount.h>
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
#import <Foundation/Foundation.h>

// 预算在持锁进程里重新读取。两个卷共享容器时池下限已经包含对方的新增占用。
static int budget(int fd,unsigned long long need,unsigned long long pool) {
  struct statfs v;
  if(fstatfs(fd,&v))return 0;
  if(!strcmp(v.f_fstypename,"apfs")){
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
static void reply(const char *text) {puts(text); fflush(stdout);}
static int trusted(int fd) {
  struct statfs vol;
  return !fstatfs(fd,&vol)&&(!strcmp(vol.f_fstypename,"apfs")||!strcmp(vol.f_fstypename,"hfs"))&&
    !(vol.f_flags&(MNT_IGNORE_OWNERSHIP|MNT_RDONLY))&&(vol.f_flags&MNT_LOCAL);
}
// 日志先写独占临时件再发布。即使持锁方被杀，也不会留下半份正式凭据。
static int save(int profile,const char *file,size_t size) {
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
    if(fread(buf,1,len,stdin)!=len||write(fd,buf,len)!=(ssize_t)len)return 80;
    size-=len;
  }
  if(fsync(fd)||close(fd)||renameatx_np(profile,tmp,profile,file,registry?0:RENAME_EXCL)||fsync(profile))return 81;
  return 0;
}
static int locked(int parent,int profile) {
  if(!trusted(parent)||!trusted(profile))return 71;
  if(flock(profile,LOCK_EX|LOCK_NB)||flock(parent,LOCK_EX|LOCK_NB))return 72;
  reply("locked");
  char line[PATH_MAX+200],id[37],from[64],to[64],file[80];
  while(fgets(line,sizeof(line),stdin)){
    struct stat s;
    unsigned long long wrapper,root,t,l,tp,lp;
    size_t size;
    int pos=0;
    if(!strchr(line,'\n'))return 64;
    line[strcspn(line,"\n")]=0;
    if(sscanf(line,"save %79s %zu",file,&size)==2){
      int result=save(profile,file,size);
      if(result)return result;
      reply("saved");
    }else if(sscanf(line,"publish %36[0-9a-f-] %llu %llu %llu %llu %llu %llu",id,&wrapper,&root,&t,&l,&tp,&lp)==7&&strlen(id)==36){
      snprintf(from,sizeof(from),".stage-%s",id);
      snprintf(to,sizeof(to),"Shiye-%s",id);
      int stage=openat(parent,from,O_DIRECTORY|O_NOFOLLOW|O_RDONLY);
      if(stage<0||fstat(stage,&s)||s.st_ino!=wrapper||
         fstatat(stage,"library",&s,AT_SYMLINK_NOFOLLOW)||s.st_ino!=root||
         !(s.st_flags&UF_IMMUTABLE))return 73;
      if(!budget(profile,l,lp)||!budget(parent,t,tp)){reply("insufficient");return 85;}
      if(renameatx_np(parent,from,parent,to,RENAME_EXCL)||fsync(parent)||close(stage))return 74;
      reply("published");
    }else if(sscanf(line,"release %36[0-9a-f-] %llu %n",id,&root,&pos)==2&&pos&&strlen(id)==36){
      // 只解封本事务目标下的指定对象。进程死亡就不可能继续执行后续指令。
      char path[PATH_MAX];const char *name=line+pos;
      if(!*name||*name=='/'||strstr(name,"../")||!strcmp(name,"..")||(!strcmp(name+((strlen(name)>3)?strlen(name)-3:0),"/.."))||
         snprintf(path,sizeof(path),"Shiye-%s/library/%s",id,name)>=(int)sizeof(path))return 82;
      int fd=openat(parent,path,O_RDONLY|O_NOFOLLOW_ANY);
      if(fd<0||fstat(fd,&s)||s.st_ino!=root||s.st_uid!=getuid()||(s.st_mode&077)||
        (!S_ISDIR(s.st_mode)&&(!S_ISREG(s.st_mode)||s.st_nlink!=1))||
        fchflags(fd,s.st_flags&~UF_IMMUTABLE)||fsync(fd)||close(fd))return 83;
      reply("released");
    }else if(sscanf(line,"activate %36[0-9a-f-] %llu",id,&root)==2&&strlen(id)==36){
      snprintf(from,sizeof(from),"%s.intent",id);
      snprintf(to,sizeof(to),"%s.activated",id);
      if(fstatat(profile,from,&s,AT_SYMLINK_NOFOLLOW)||s.st_ino!=root||
         renameatx_np(profile,from,profile,to,RENAME_EXCL)||fsync(profile))return 84;
      reply("activated");
    }else return 64;
  }
  return 0;
}
int main(int n,char **v) {
  if(n<4)return 64;
  if(!strcmp(v[1],"clone"))return clonefile(v[2],v[3],CLONE_NOFOLLOW)?errno:0;
  if(!strcmp(v[1],"hold")&&n==6)
    return locked(checked(v[2],v[3],1),checked(v[4],v[5],1));
  if(n!=4)return 64;
  int fd=checked(v[2],v[3],0);
  struct stat s;
  if(fstat(fd,&s))return 75;
  if(!strcmp(v[1],"state")){
    printf("%d %lld.%09ld\n",!!(s.st_flags&UF_IMMUTABLE),(long long)s.st_ctimespec.tv_sec,s.st_ctimespec.tv_nsec);
    return 0;
  }
  if(!strcmp(v[1],"check"))return (s.st_flags&UF_IMMUTABLE)?0:76;
  if(strcmp(v[1],"seal"))return 64;
  if(fchflags(fd,s.st_flags|UF_IMMUTABLE)||fsync(fd))return 77;
  return 0;
}
