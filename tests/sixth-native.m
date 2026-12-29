// 只替换本测试进程读到的系统返回值，不挂载卷、不改变配额，直接调用受验源码中的预算函数。
#import <Foundation/Foundation.h>
#include <sys/mount.h>
#include <sys/quota.h>
#include <errno.h>
#include <unistd.h>
static int mode,queries;
static int fakeStat(int fd,struct statfs *v){
 if(fstatfs(fd,v))return -1;
 strcpy(v->f_fstypename,"hfs");
 v->f_bavail=v->f_bfree=1425969152ULL/4096;
 v->f_bsize=4096;
 if(mode>=2)v->f_flags|=MNT_QUOTA;else v->f_flags&=~MNT_QUOTA;
 return 0;
}
static int __attribute__((unused)) fakeQuota(const char *path,int cmd,int id,caddr_t out){
 queries++;
 if(mode==0){errno=EPERM;return -1;}
 int group=(cmd&SUBCMDMASK)==GRPQUOTA;
 if((cmd&~SUBCMDMASK)==Q_QUOTASTAT){*(int*)out=(mode>=2&&mode!=8&&(!group||mode==6));return 0;}
 if((cmd&~SUBCMDMASK)!=Q_GETQUOTA||mode==2){errno=EPERM;return -1;}
 struct dqblk *d=(struct dqblk*)out;
 d->dqb_id=id;d->dqb_curbytes=4096;
 if(mode!=7)d->dqb_bhardlimit=group?8191:12288;
 if(mode==4)d->dqb_bsoftlimit=8191;
 if(mode==5)d->dqb_curbytes=12288;
 if(mode==9)d->dqb_ihardlimit=1;
 return 0;
}
#define quotactl fakeQuota
#define fstatfs fakeStat
#define main tool_main
#include "../publish.c"
#undef main
int main(void){
 int fd=open(".",O_RDONLY|O_DIRECTORY),bad=0;
 int want[]={-1,1,-1,1,0,0,0,1,-1,-1};
 for(mode=0;mode<10;mode++){
 queries=0;int got=budget(fd,8192,8192);
 printf("simulated mode=%d calls=%d expected=%d actual=%d\n",mode,queries,want[mode],got);
 if(got!=want[mode]||queries==0)bad++;
 }
 return bad;
}
