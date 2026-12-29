"use strict";
const assert=require("node:assert/strict"), fs=require("node:fs"), {join,dirname}=require("node:path");
const {randomUUID}=require("node:crypto"), {Worker}=require("node:worker_threads");
const {hash,environmentFor}=require("../chunks"), g=require("../guard");
const profiles=new Map();
const exists=p=>!!fs.lstatSync(p,{throwIfNoEntry:false});
function sessionIndex(profile,lib){
  assert(fs.realpathSync(profile)===profile && fs.realpathSync(lib.root)===lib.root);
  const root=lib.root, library=lib.db.id, entity=g.owned(root,true);
  if(!profiles.has(profile))profiles.set(profile,{states:new Map(),roots:{},stamp:null});
  const host=profiles.get(profile), registry=join(profile,"location-v2.json");
  const id=require("../records.cjs").part(root,library,lib.instance);
  if(!host.states.has(id))host.states.set(id,{entity,version:0,temporary:new Map()});
  const state=host.states.get(id);
  assert(state.entity===entity && !state.live);
  const block=new Int32Array(new SharedArrayBuffer(4));
  let i,p,command;
  const session=owner=>owner===lib && i.lib===lib && i.publicationSession===session &&
    lib.root===root && lib.db.id===library && g.owned(root,true)===entity;
  // 等上一代线程退出，核回当前主清单，才可为下一次读取替换独立登记。
  function register(){
    assert(session(lib) && !state.live && !host.writer && g.manifest(root,hash(lib.db)));
    if(host.stamp)assert.equal(g.registrationStamp(profile),host.stamp);
    else assert(!exists(registry));
    const prior=host.roots[library];
    if(prior) assert(prior.root===root && prior.identity===entity && prior.secret===lib.secret &&
      (lib.db.rev>prior.rev || (lib.db.rev===prior.rev && hash(lib.db)===prior.checksum)));
    host.roots[library]={root,identity:entity,secret:lib.secret,rev:lib.db.rev,checksum:hash(lib.db)};
    const data={id:library,roots:host.roots};
    const tmp=registry+"."+randomUUID()+".tmp";
    fs.writeFileSync(tmp,JSON.stringify({data,checksum:hash(data)}),{flag:"wx",mode:0o600,flush:true});
    fs.renameSync(tmp,registry);
    g.flush(profile);
    host.stamp=g.registration(profile,lib).stamp;
  }
  function valid(s){
    return s?.session===session && session(lib) && s.profile===profile && s.partition===id &&
      s.root===root && s.library===library && s.digest===hash(lib.db) && g.manifest(root,s.digest) &&
      host.stamp===g.registrationStamp(profile) && host.roots[library].checksum===s.digest;
  }
  const clean=()=>!["-journal","-shm","-wal"].some(x=>exists(p.cache+x));
  function route(s){
    if(!valid(s)||state.pending||!state.receipt || i.stopState(lib)!=="paused" ||
      g.owned(p.stop)!==state.receipt.marker || g.owned(p.dir,true)!==state.folder)return;
    return state.decision?"managed":"cleared";
  }
  const guard={...g,
    watchOrderFailure(fail,scope,healthy){return healthy();},
    publishRequest(dir,tmp,kind="clear"){
      assert(dir===p.dir && dirname(tmp)===dir && ["guard","cancel","clear"].includes(kind));
      const target=join(dir,kind+".pending"), tag=g.owned(tmp);
      fs.linkSync(tmp,target);
      fs.unlinkSync(tmp);
      assert.equal(g.owned(target),tag);
    },
    spawnIndex(data){
      assert(data.partition===id && data.lease===state.live.lease && data.actor===state.live.actor &&
        data.cacheId===state.cache && route(i.localScope(lib))==="managed");
      const worker=new Worker(require.resolve("./session-worker.cjs"),{workerData:{...data,library,
        block,marker:state.receipt.marker,decision:state.decision.request}});
      worker.on("error",e=>console.error(e));
      return worker;
    },
    indexBinding(pr,owner,digest,gate){
      assert(pr===profile && owner===lib && gate===state.live.gate);
      const r=g.registration(pr,lib);
      assert.equal(r.digest,digest);
      return {gate,digest,partition:id,registry:r.stamp,identity:r.entity,library,rev:r.rev,
        row:r.row,instance:lib.instance??null,decision:state.decision.request};
    },
    indexCurrent(pr,r,t){
      return session(lib) && state.live===i.live && pr===profile && r===root && state.live?.gate===t.gate &&
        !block[0] && !t.gate[0] && t.gate[2]!==3 && t.decision===state.decision?.request &&
        g.sameRegistration(pr,r,t) && g.manifest(r,t.digest);
    },
    local:{
      // 只有模拟登记的首代才代表从未建索引，不能把 route 未决当作未建。
      untracked(s) {
        return valid(s) && state.version === 0 && !state.pending && !state.receipt &&
          !state.decision && !state.live && !i.stopState(lib);
      },
      route,
      use(s,run){ if(route(s)==="managed")return run("managed"); },
      revision(s){assert(valid(s));return lib.db.rev;},
      prepareAction(s){
        assert(route(s)==="managed" && state.decision.notice==="338/e5175");
        return {mode:"managed"};
      },
      item(s,ref,reason,run){
        if(!ref.result || reason!=="retain" || route(s)!=="managed")return false;
        for(const row of lib.db.items.filter(x=>!x.deleted)){
          const file=row.files.find(f=>f.key===ref.key), note=ref.key==="note-"+row.id && row.text?.trim();
          if(!note && !file)continue;
          const digest=note?hash(row.text):file.hash;
          const fields=[id,row.id,digest,note?undefined:file.name,environmentFor(note?{note:true}:file)];
          if(!note){
            const base=join(root,"files"), folder=join(base,file.key);
            for(const d of [root,base,folder]){
              const t=fs.lstatSync(d,{bigint:true});
              assert(t.isDirectory());
              fields.push(String(t.dev),String(t.ino));
            }
            const f=fs.lstatSync(join(folder,file.name),{bigint:true});
            assert(f.size===BigInt(file.size) && f.isFile() && f.nlink===1n);
            fields.push(String(f.ino),String(f.ctimeNs),String(f.mode));
          }
          const target=Object.freeze({key:ref.key,doc:row.id,digest,stamp:hash(fields),
            identity:note?null:g.sourceIdentity(root,file.key,file.name)});
          const proof=i.localChoice(s,ref,target);
          assert(proof.query===target && proof.stamp===target.stamp && !proof.pending &&
            proof.selected.stamp===target.stamp && proof.selected.error==="");
          run("managed");
          return true;
        }
        return false;
      }
    }
  };
  function manage(index,owner,op,x={}){
    assert(index===i && owner===lib && session(lib));
    const live=x.live;
    if(op==="start"){
      assert(!host.writer && !state.live && !block[0] && route(i.localScope(lib))==="managed");
      state.live=host.writer=live;
      return;
    }
    if(op==="retire"){
      assert(live===state.live && host.writer===live && live.exited && !state.temporary.size);
      state.live=host.writer=null;
      return;
    }
    if(op==="next")return {phase:state.receipt && !state.cache?"complete":"open",stage:"block"};
    if(op==="create" || op==="birth"){
      assert(live===state.live && live.owner===owner && !state.pending && clean());
      if(op==="birth")return;
      if(!state.cache){
        fs.writeFileSync(p.cache,"",{flag:"wx",mode:0o600,flush:true});
        state.cache=g.owned(p.cache);
      }
      assert.equal(g.owned(p.cache),state.cache);
      return state.cache;
    }
    if(op==="temporary"){
      assert(live===state.live && x.args[0]==="parse" && !block[0]);
      const instance=randomUUID(), name="parse."+instance+".pending", path=join(p.dir,name);
      fs.writeFileSync(path,x.args[2],{flag:"wx",mode:0o600,flush:true});
      const ref={name,id:g.owned(path),instance};
      state.temporary.set(instance,ref);
      return ref;
    }
    if(op==="retireTemporary"){
      const ref=x.released,path=join(p.dir,ref.name);
      assert(live===state.live && state.temporary.get(ref.instance)===ref && g.owned(path)===ref.id);
      fs.unlinkSync(path);
      return state.temporary.delete(ref.instance);
    }
    assert(command && x.cleaning===command.token && !i.live && !i.closing && !host.writer && !state.temporary.size);
    const {token}=command;
    if(op==="drain"){
      assert(state.pending && token.created && token.folder===g.owned(p.dir,true));
      if(exists(p.stop))assert.equal(g.owned(p.stop),state.receipt.marker);
      fs.writeFileSync(p.stop,"clearing",{flag:state.receipt?"w":"wx",mode:0o600,flush:true});
      g.flush(profile);
      return command.gate={origin:token.identity,fence:++state.version};
    }
    if(op==="capture"){
      assert(command.gate && clean() && (!state.cache || g.owned(p.cache)===state.cache));
      assert.deepEqual(fs.readdirSync(p.dir),state.cache?["content.sqlite"]:[]);
      const items=state.cache?[{kind:"cache",id:state.cache,image:g.cacheStamp(p.cache)}]:[];
      return command.inventory={items,inventoryDigest:hash(items)};
    }
    if(op==="remove"){
      const [item]=command.inventory.items;
      assert(item.id===state.cache && g.cacheStamp(p.cache)===item.image && clean());
      fs.unlinkSync(p.cache);
      state.cache=null;
      return {remaining:0};
    }
    if(op==="complete"){
      assert(command.inventory && !state.cache && !fs.readdirSync(p.dir).length);
      assert.equal(fs.readFileSync(p.stop,"utf8"),"clearing");
      fs.writeFileSync(p.stop,"paused",{flush:true});
      g.flush(p.dir);g.flush(profile);
      state.folder=g.owned(p.dir,true);
      return state.receipt={...command.gate,inventoryDigest:command.inventory.inventoryDigest,marker:g.owned(p.stop)};
    }
    assert.equal(op,"verify");
    return x.args[0]===state.receipt && g.owned(p.stop)===state.receipt.marker && clean();
  }
  const path=require.resolve("../content"),load=require("node:module").createRequire(path), mod={exports:{}};
  require("node:vm").compileFunction(fs.readFileSync(path,"utf8"),["module","require","__dirname"],
    {filename:path})(mod,k=>k==="./guard"?guard:load(k),dirname(path));
  i=new mod.exports.ContentIndex(profile);
  i.installPublisher(()=>{},manage);
  i.lib=lib;i.publicationSession=session;p=i.paths(lib);
  register();
  async function clear(clear=true){
    assert(valid(i.localScope(lib)) && !state.pending && !command);
    const token=i.prepareClear(lib);
    i.checkQuestion(lib,token);
    state.pending=true;state.decision=null;
    Atomics.store(block,0,1);
    command={token};
    await i.stop(lib,clear,token);
    assert.equal(i.takeClearOrigin(lib,token),state.receipt.marker);
    state.pending=false;command=null;
  }
  function approve(){
    const s=i.localScope(lib);
    assert.equal(i.rebuildRoute(lib),"cleared");
    state.decision=require("./decision.cjs")(s,()=>{
      assert(route(s)==="cleared" && !i.live && clean() && !fs.readdirSync(p.dir).length);
      return {...s,lib,currentId:library,entity,lineage:id,rev:lib.db.rev,manifest:s.digest,session:lib.secret,
        registration:host.stamp,cache:state.folder,access:library,observed:state.version,localReaders:[profile],
        stop:{value:"paused",entity:state.receipt.marker},
        blocks:Object.fromEntries(["question","clear","cancel","quarantine","handoff","conflict","oldRoots"].map(k=>[k,null]))};
    });
    Atomics.store(block,0,0);
    assert.equal(i.localMode(lib),"managed");
  }
  return {index:i,guard,clear,approve,register};
}
module.exports={sessionIndex};
