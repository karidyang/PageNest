// 阈值来自 JS 的分组计算，仅模拟内核返回值，避免改变实际文件的组或卷配额。
#import <Foundation/Foundation.h>
#include <sys/mount.h>
#include <sys/quota.h>
#include <unistd.h>
static uint64_t userLeft,groupLeft,freeBytes;
static int unknown;
static int fakeStat(int fd,struct statfs *v){
  if(fstatfs(fd,v))return -1;
  strcpy(v->f_fstypename,"hfs");
  v->f_bsize=4096;
  v->f_bavail=freeBytes/4096;
  return 0;
}
static int fakeQuota(const char *path,int cmd,int id,caddr_t out){
  if(unknown)return -1;
  if((cmd&~SUBCMDMASK)==Q_QUOTASTAT){*(int*)out=1;return 0;}
  if((cmd&~SUBCMDMASK)!=Q_GETQUOTA)return -1;
  struct dqblk *q=(struct dqblk*)out;
  q->dqb_id=id;
  q->dqb_bhardlimit=(cmd&SUBCMDMASK)==GRPQUOTA?groupLeft:userLeft;
  return 0;
}
#define quotactl fakeQuota
#define fstatfs fakeStat
#define main tool_main
#include "../publish.c"
#undef main
int main(void){
  int fd=open(".",O_RDONLY|O_DIRECTORY),bad=0;
  for(int count=1;count<=2;count++)for(int same=0;same<=1;same++)for(int mode=0;mode<6;mode++){
    uint64_t reserve=1ULL<<30,meta=1ULL<<24,target=meta+8192*count,total=target+meta+reserve;
    userLeft=total-(mode==3?4096:0);
    freeBytes=total-(mode==4?4096:0);
    unknown=mode==5;
    uint64_t a=same?total:target+reserve,b=same?total:meta+reserve;
    groupLeft=a-(mode==1||(same&&mode==2)?4096:0);
    int t=budget(fd,total,a);
    groupLeft=b-(mode==2||(same&&mode==1)?4096:0);
    int l=budget(fd,total,b);
    printf("simulated count=%d same=%d mode=%d total=%llu groups=%llu,%llu results=%d,%d\n",count,same,mode,total,a,b,t,l);
    if(unknown?(l!=-1||t!=-1):(t!=(mode==0||(mode==2&&!same))||l!=(mode==0||(mode==1&&!same))))bad++;
  }
  return bad;
}
