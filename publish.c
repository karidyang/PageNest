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

// 固定目录句柄，锁随进程退出释放。只在持锁进程内用原子排他改名，避免检查后抢占。
static int checked(const char *path, const char *ino, int dir){
 int fd=open(path,O_RDONLY|O_NOFOLLOW|(dir?O_DIRECTORY:0));
 struct stat s;
 if(fd<0||fstat(fd,&s)||s.st_ino!=strtoull(ino,NULL,10)||s.st_uid!=getuid()||
    (!S_ISDIR(s.st_mode)&&(!S_ISREG(s.st_mode)||s.st_nlink!=1)))exit(70);
 return fd;
}
int main(int n,char **v){
 if(n<4)return 64;
 if(!strcmp(v[1],"clone"))return clonefile(v[2],v[3],CLONE_NOFOLLOW)?errno:0;
 if(!strcmp(v[1],"hold")&&n==6){
  int parent=checked(v[2],v[3],1),profile=checked(v[4],v[5],1);
  struct statfs vol;
  if(fstatfs(parent,&vol)||(strcmp(vol.f_fstypename,"apfs")&&strcmp(vol.f_fstypename,"hfs"))||
     (vol.f_flags&(MNT_IGNORE_OWNERSHIP|MNT_RDONLY))||!(vol.f_flags&MNT_LOCAL))return 71;
  if(fstatfs(profile,&vol)||(vol.f_flags&(MNT_IGNORE_OWNERSHIP|MNT_RDONLY))||!(vol.f_flags&MNT_LOCAL))return 71;
  if(flock(profile,LOCK_EX|LOCK_NB)||flock(parent,LOCK_EX|LOCK_NB))return 72;
  puts("locked");fflush(stdout);
  char id[37],from[64],to[64];unsigned long long wrapper,root;
  if(scanf("%36[0-9a-f-] %llu %llu",id,&wrapper,&root)!=3)return 0;
  if(strlen(id)!=36)return 64;
  snprintf(from,sizeof(from),".stage-%s",id);
  snprintf(to,sizeof(to),"Shiye-%s",id);
  struct stat s;
  int stage=openat(parent,from,O_DIRECTORY|O_NOFOLLOW|O_RDONLY);
  if(stage<0||fstat(stage,&s)||s.st_ino!=wrapper||
     fstatat(stage,"library",&s,AT_SYMLINK_NOFOLLOW)||s.st_ino!=root||
     !(s.st_flags&UF_IMMUTABLE))return 73;
  if(renameatx_np(parent,from,parent,to,RENAME_EXCL)||fsync(parent))return 74;
  puts("published");fflush(stdout);
  while(getchar()!=EOF){}
  return 0;
 }
 // 仅对本次私有副本逐个设置用户不可变位，绝不递归跟随未知路径或改源文件。
 if(n!=4)return 64;
 int fd=checked(v[2],v[3],0);
 struct stat s;
 if(fstat(fd,&s))return 75;
 if(!strcmp(v[1],"check"))return (s.st_flags&UF_IMMUTABLE)?0:76;
 int seal=!strcmp(v[1],"seal");
 if(!seal&&strcmp(v[1],"release"))return 64;
 if(fchflags(fd,seal?s.st_flags|UF_IMMUTABLE:s.st_flags&~UF_IMMUTABLE)||fsync(fd))return 77;
 return 0;
}
