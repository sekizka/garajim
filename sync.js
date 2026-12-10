/* Garajım — Supabase bulut eşitlemesi. Telefondaki IndexedDB çalışmaya devam eder; her değişiklik buluta da yazılır,
   giriş yapılan her cihazda buluttan geri gelir. */
(function(){
  var CFG=window.GARAJ_SB||{};
  var L=window.claudeLocal;
  var api={state:'off',uid:null,email:null,last:null,err:null,pending:0,subs:[]};
  window.garajSync=api;
  if(!CFG.url||!window.supabase||!L){api.state='yok';return}
  var sb=window.supabase.createClient(CFG.url,CFG.key,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true,flowType:'pkce',storageKey:'garaj-sb'}});
  api.client=sb;

  function ls(k,v){try{if(v===undefined)return localStorage.getItem(k);if(v===null)localStorage.removeItem(k);else localStorage.setItem(k,v)}catch(e){return null}}
  var dirty;try{dirty=JSON.parse(ls('garaj-sync-dirty')||'null')}catch(e){}
  if(!dirty||!dirty.d)dirty={d:{},f:{}};
  function saveDirty(){ls('garaj-sync-dirty',JSON.stringify(dirty));api.pending=Object.keys(dirty.d).length+Object.keys(dirty.f).length}
  saveDirty();
  function emit(){api.subs.slice().forEach(function(f){try{f(api)}catch(e){}})}
  api.on=function(f){api.subs.push(f);f(api);return function(){var i=api.subs.indexOf(f);if(i>-1)api.subs.splice(i,1)}};
  function set(st,err){api.state=st;api.err=err||null;emit()}

  L.setHook(function(kind,id,del){
    if(kind==='doc')dirty.d[id]=1;
    else if(kind==='file')dirty.f[id]=del?'del':1;
    else if(kind==='import'){
      // Çıkışlıyken yüklenen yedek buluttakilerin üzerine yazılmaz: girişte yalnızca bulutta olmayanlar gönderilir.
      if(api.uid){id.docs.forEach(function(p){dirty.d[p]=1});id.files.forEach(function(f){dirty.f[f]=1});if(id.replace)ls('garaj-sync-full','1')}
      else{if(id.replace){dirty={d:{},f:{}}}ls('garaj-sync-uid',null)}}
    saveDirty();emit();later()});

  var tmr=null,running=false,again=false;
  function later(ms){clearTimeout(tmr);tmr=setTimeout(run,ms||1500)}
  function chunk(a,n){var o=[];for(var i=0;i<a.length;i+=n)o.push(a.slice(i,i+n));return o}
  function chain(arr,fn){return arr.reduce(function(p,x){return p.then(function(){return fn(x)})},Promise.resolve())}
  function ok(r){if(r&&r.error)throw r.error;return r?r.data:null}
  function fpath(id){return api.uid+'/'+id}

  function remoteIndex(){ // buluttaki tüm yolları (silinenler dahil) getirir
    var out={},from=0;
    function page(){return sb.from('garaj_docs').select('path,deleted').range(from,from+999).then(ok).then(function(rows){
      rows.forEach(function(r){out[r.path]=r.deleted?'del':1});if(rows.length===1000){from+=1000;return page()}return out})}
    return page()}
  function remoteFiles(){var out={},off=0;
    function page(){return sb.storage.from('garaj-files').list(api.uid,{limit:1000,offset:off}).then(ok).then(function(rows){
      (rows||[]).forEach(function(r){if(r.name&&r.id!==null)out[r.name]=1});if(rows&&rows.length===1000){off+=1000;return page()}return out})}
    return page()}

  function firstSync(){ // bu cihazda bu hesapla ilk eşitleme ya da yedekten tam yükleme
    var full=ls('garaj-sync-full')==='1';
    return Promise.all([remoteIndex(),remoteFiles()]).then(function(r){var ri=r[0],rf=r[1],local=L.docPaths();
      local.forEach(function(p){if(full||!ri[p])dirty.d[p]=1});
      if(full)Object.keys(ri).forEach(function(p){if(ri[p]===1&&local.indexOf(p)<0)dirty.d[p]=1}); // L'de yok → silindi olarak gönderilir
      L.fileIds().forEach(function(id){if(!rf[id])dirty.f[id]=1});
      saveDirty();ls('garaj-sync-full',null);ls('garaj-sync-pull',null)})}

  function pushDocs(){var paths=Object.keys(dirty.d);if(!paths.length)return Promise.resolve();
    return chain(chunk(paths,200),function(ps){
      var rows=ps.map(function(p){var d=L.docData(p);return{user_id:api.uid,path:p,data:d===undefined?null:d,deleted:d===undefined||d===null}});
      return sb.from('garaj_docs').upsert(rows,{onConflict:'user_id,path'}).then(ok).then(function(){ps.forEach(function(p){delete dirty.d[p]});saveDirty();emit()})})}
  function pushFiles(){var ids=Object.keys(dirty.f);if(!ids.length)return Promise.resolve();
    return chain(ids,function(id){var st=sb.storage.from('garaj-files');
      if(dirty.f[id]==='del')return st.remove([fpath(id)]).then(ok).then(function(){delete dirty.f[id];saveDirty();emit()});
      var f=L.fileInfo(id);if(!f){delete dirty.f[id];saveDirty();return}
      return st.upload(fpath(id),f.blob,{upsert:true,contentType:f.type||'application/octet-stream'}).then(ok).then(function(){delete dirty.f[id];saveDirty();emit()})})}

  function pull(){var since=ls('garaj-sync-pull')||'1970-01-01T00:00:00Z',max=since;
    function page(){return sb.from('garaj_docs').select('path,data,deleted,updated_at').gt('updated_at',since).order('updated_at').limit(1000).then(ok).then(function(rows){
      return chain(rows,function(r){if(r.updated_at>max)max=r.updated_at;if(dirty.d[r.path])return; // telefonda gönderilmeyi bekleyen daha yeni değişiklik var
        return L.applyRemote(r.path,r.deleted?undefined:r.data)}).then(function(){if(rows.length===1000){since=max;return page()}})})}
    return page().then(function(){ls('garaj-sync-pull',max)})}

  function pullFiles(){return remoteFiles().then(function(rf){var have={};L.fileIds().forEach(function(id){have[id]=1});
    var need=Object.keys(rf).filter(function(id){return !have[id]&&dirty.f[id]!=='del'});
    return chain(need,function(id){return sb.storage.from('garaj-files').download(fpath(id)).then(ok).then(function(b){return L.putRemoteFile(id,b,b.type)}).catch(function(){})})})}

  function run(){
    if(!api.uid)return Promise.resolve();
    if(navigator.onLine===false){set('offline');return Promise.resolve()}
    if(running){again=true;return Promise.resolve()}
    running=true;set('sync');
    return L.ready.then(function(){return ls('garaj-sync-uid')!==api.uid||ls('garaj-sync-full')==='1'?firstSync().then(function(){ls('garaj-sync-uid',api.uid)}):null})
      .then(pushDocs).then(pushFiles).then(pull).then(pullFiles)
      .then(function(){api.last=new Date();ls('garaj-sync-last',api.last.toISOString());set('ok')},
        function(e){console.warn('eşitleme',e);set('err',(e&&(e.message||e.error_description))||'Bağlantı hatası')})
      .then(function(){running=false;if(again){again=false;later(300)}})}
  api.run=run;

  function onSession(s){var u=s&&s.user;var was=api.uid;api.uid=u?u.id:null;api.email=u?u.email:null;
    var l=ls('garaj-sync-last');api.last=l?new Date(l):null;
    if(!api.uid){set('off');return}
    if(was!==api.uid)run();else emit()}
  sb.auth.getSession().then(function(r){onSession(r.data&&r.data.session)});
  sb.auth.onAuthStateChange(function(ev,s){if(ev==='PASSWORD_RECOVERY'){api.recovery=true}onSession(s);if(ev==='PASSWORD_RECOVERY')emit()});

  api.signIn=function(email,pw){return sb.auth.signInWithPassword({email:email,password:pw}).then(ok)};
  api.signUp=function(email,pw){return sb.auth.signUp({email:email,password:pw,options:{emailRedirectTo:CFG.site||location.href.split('#')[0].split('?')[0]}}).then(ok)};
  api.reset=function(email){return sb.auth.resetPasswordForEmail(email,{redirectTo:CFG.site||location.href.split('#')[0].split('?')[0]}).then(ok)};
  api.newPassword=function(pw){return sb.auth.updateUser({password:pw}).then(ok).then(function(){api.recovery=false;emit()})};
  api.signOut=function(){return sb.auth.signOut().then(function(){ls('garaj-sync-uid',null);ls('garaj-sync-pull',null)})};

  window.addEventListener('online',function(){later(500)});
  document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')later(400)});
  setInterval(function(){if(document.visibilityState==='visible')run()},5*60*1000);
})();
