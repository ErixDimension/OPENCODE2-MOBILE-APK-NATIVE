const { execFile } = require('child_process');
function run(cmd, args, input, timeout=20000){return new Promise(resolve=>{const p=execFile(cmd,args,{timeout},(e,stdout,stderr)=>resolve({ok:!e,out:String(stdout||''),err:String(stderr||e?.message||'')}));if(input)p.stdin.end(input);else p.stdin.end();});}
const addrRe=/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/;
function createPhantomManager({send,jsonBody,readBody}){
  async function status(){
    const dev=await run('adb',['devices']);
    const connected=/\tdevice\b/.test(dev.out);
    let monitor=null,max=null;
    if(connected){
      monitor=(await run('adb',['shell','settings','get','global','settings_enable_monitor_phantom_procs'])).out.trim();
      max=(await run('adb',['shell','device_config','get','activity_manager','max_phantom_processes'])).out.trim();
    }
    const applied=monitor==='false'&&max==='2147483647';
    return {connected,registered:connected,monitor,max,applied,devices:dev.out.trim()};
  }
  async function apply(){
    await run('adb',['shell','settings','put','global','settings_enable_monitor_phantom_procs','false']);
    await run('adb',['shell','device_config','put','activity_manager','max_phantom_processes','2147483647']);
    return status();
  }
  async function handle(req,res,url){
    if(!url.pathname.startsWith('/api/phantom/'))return false;
    try{
      if(url.pathname==='/api/phantom/status'&&req.method==='GET'){send(res,200,jsonBody(await status()));return true;}
      if(url.pathname==='/api/phantom/pair'&&req.method==='POST'){
        const b=JSON.parse(await readBody(req)||'{}');
        if(!addrRe.test(b.address||'')||!/^\d{6}$/.test(b.code||'')){send(res,400,jsonBody({error:'Alamat pairing IP:port dan kode 6 digit wajib benar.'}));return true;}
        const r=await run('adb',['pair',b.address],b.code+'\n');
        const ok=/Successfully paired/.test(r.out);
        send(res,ok?200:400,jsonBody({ok,message:ok?'Pairing berhasil. Sekarang masukkan Alamat IP & Port utama lalu Connect & Terapkan.':(r.out+r.err).trim()||'Pairing gagal. Pastikan dialog kode tetap terbuka.'}));
        return true;
      }
      if(url.pathname==='/api/phantom/connect-apply'&&req.method==='POST'){
        const b=JSON.parse(await readBody(req)||'{}');
        if(b.address){
          if(!addrRe.test(b.address)){send(res,400,jsonBody({error:'Alamat connect IP:port tidak benar.'}));return true;}
          const c=await run('adb',['connect',b.address]);
          if(!/connected to|already connected/.test(c.out)){send(res,400,jsonBody({error:(c.out+c.err).trim()||'Connect gagal. Cek Alamat IP & Port utama.'}));return true;}
        }
        const st=await status();
        if(!st.connected){send(res,400,jsonBody({error:'Belum terdaftar/terhubung. Lakukan pairing dulu.'}));return true;}
        send(res,200,jsonBody(await apply()));return true;
      }
    }catch(e){send(res,500,jsonBody({error:e.message}));return true;}
    return false;
  }
  return {handle};
}
module.exports={createPhantomManager};
