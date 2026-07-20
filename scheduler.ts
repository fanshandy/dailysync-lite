import express from 'express';
import cron from 'node-cron';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = 9610;
const ENC_KEY = process.env.ENC_KEY || 'dailysync-secret-key-2024';
const CONFIG_PATH = '/app/db/config.json';

// Encrypt/decrypt helpers
function encrypt(text: string): string {
  const cipher = crypto.createCipheriv('aes-256-cbc', crypto.createHash('sha256').update(ENC_KEY).digest(), Buffer.from(ENC_KEY.slice(0, 16)));
  let enc = cipher.update(text, 'utf8', 'hex');
  enc += cipher.final('hex');
  return enc;
}

function decrypt(enc: string): string {
  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', crypto.createHash('sha256').update(ENC_KEY).digest(), Buffer.from(ENC_KEY.slice(0, 16)));
    let dec = decipher.update(enc, 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  } catch {
    return '';
  }
}

interface Config {
  cn_user: string;
  cn_pass_enc: string;
  global_user: string;
  global_pass_enc: string;
}

interface HistoryEntry {
  sync_time: string;
  success: boolean;
  message: string;
  duration: number;
  cn_count: number;
  global_count: number;
}

async function readConfig(): Promise<Config | null> {
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf-8');
    return JSON.parse(raw) as Config;
  } catch {
    return null;
  }
}

async function writeConfig(config: Config): Promise<void> {
  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

async function readHistory(): Promise<HistoryEntry[]> {
  try {
    const raw = await fs.readFile('/app/db/history.json', 'utf-8');
    return JSON.parse(raw) as HistoryEntry[];
  } catch {
    return [];
  }
}

async function writeHistory(entries: HistoryEntry[]): Promise<void> {
  await fs.mkdir('/app/db', { recursive: true });
  await fs.writeFile('/app/db/history.json', JSON.stringify(entries, null, 2), 'utf-8');
}

// Sync
let syncInProgress = false;
async function doSync(): Promise<{ success: boolean; message: string; cnCount: number; globalCount: number }> {
  const config = await readConfig();
  if (!config || !config.cn_user || !config.global_user) {
    return { success: false, message: '未配置佳明账号', cnCount: 0, globalCount: 0 };
  }

  const cnPwd = decrypt(config.cn_pass_enc);
  const globalPwd = decrypt(config.global_pass_enc);
  if (!cnPwd || !globalPwd) {
    return { success: false, message: '佳明密码解密失败，请重新保存配置', cnCount: 0, globalCount: 0 };
  }

  return new Promise((resolve) => {
    const startTime = Date.now();
    const child = spawn('yarn', ['sync_cn'], {
      cwd: '/app',
      env: {
        ...process.env,
        GARMIN_USERNAME_DEFAULT: config.cn_user,
        GARMIN_PASSWORD_DEFAULT: cnPwd,
        GARMIN_GLOBAL_USERNAME_DEFAULT: config.global_user,
        GARMIN_GLOBAL_PASSWORD_DEFAULT: globalPwd,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });

    child.on('close', async (code) => {
      const duration = Date.now() - startTime;
      const success = code === 0;
      let message = success ? '同步完成' : '同步失败';
      if (output.includes('No new activities') || output.includes('没有要同步的活动内容')) message = '同步完成（无新活动）';
      if (output.includes('login failed') || output.includes('Ticket not found')) message = '同步失败：佳明登录验证失败，请检查账号密码';

      let cnCount = 0, globalCount = 0;
      const actMatch = output.match(/上传第 (\d+) 条/);
      if (actMatch) cnCount = parseInt(actMatch[1]);

      // Save history
      const now = new Date();
      const syncTime = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      const msg = message + (output.length > 500 ? '\n' + output.slice(0, 500) : '\n' + output);

      try {
        const history = await readHistory();
        history.unshift({ sync_time: syncTime, success, message: msg, duration, cn_count: cnCount, global_count: globalCount });
        await writeHistory(history.slice(0, 100)); // keep last 100 records
      } catch (e) {
        console.error('Failed to save sync history:', e);
      }

      resolve({ success, message, cnCount, globalCount });
    });

    child.on('error', async (err) => {
      const duration = Date.now() - startTime;
      try {
        const history = await readHistory();
        history.unshift({ sync_time: new Date().toISOString(), success: false, message: `进程启动失败: ${err.message}`, duration, cn_count: 0, global_count: 0 });
        await writeHistory(history.slice(0, 100));
      } catch {}
      resolve({ success: false, message: `进程启动失败: ${err.message}`, cnCount: 0, globalCount: 0 });
    });
  });
}

async function scheduledSync() {
  if (syncInProgress) {
    console.log('Sync already in progress, skipping scheduled sync');
    return;
  }
  syncInProgress = true;
  console.log('Starting scheduled sync...');
  try {
    const result = await doSync();
    console.log(`Sync result: ${result.success ? 'OK' : 'FAIL'} - ${result.message}`);
  } catch (e) {
    console.error('Scheduled sync error:', e);
  }
  syncInProgress = false;
  console.log('Scheduled sync completed');
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Static files — redirect root to dashboard directly, no login needed
app.get('/', (req, res) => res.redirect('/dashboard.html'));
app.get('/dashboard.html', (req, res) => res.send(DASHBOARD_HTML));
app.use('/assets', express.static('/app/assets'));

// API: Get config (returns only usernames, not passwords)
app.get('/api/config', async (req, res) => {
  const config = await readConfig();
  res.json({
    cn_account: config?.cn_user || '',
    global_account: config?.global_user || '',
    hasConfig: !!(config && config.cn_user && config.global_user),
  });
});

// API: Save config
app.post('/api/config', async (req, res) => {
  const { cn_user, cn_password, global_user, global_password } = req.body;
  if (!cn_user || !cn_password || !global_user || !global_password) {
    return res.status(400).json({ error: '请填写所有佳明账号和密码' });
  }
  await writeConfig({
    cn_user,
    cn_pass_enc: encrypt(cn_password),
    global_user,
    global_pass_enc: encrypt(global_password),
  });
  res.json({ success: true, message: '配置已保存' });
});

// API: Manual sync
app.post('/api/sync', async (req, res) => {
  if (syncInProgress) return res.status(429).json({ error: '同步正在进行中，请稍后再试' });
  syncInProgress = true;
  try {
    const result = await doSync();
    res.json(result);
  } finally {
    syncInProgress = false;
  }
});

// API: Sync status/history
app.get('/api/status', async (req, res) => {
  const history = await readHistory();
  const config = await readConfig();
  const hasConfig = !!(config && config.cn_user && config.global_user);

  let totalCn = 0, totalGlobal = 0;
  const lastSuccess = history.find(h => h.success && h.cn_count > 0);
  if (lastSuccess) {
    totalCn = lastSuccess.cn_count || 0;
    totalGlobal = lastSuccess.global_count || 0;
  }

  res.json({
    history,
    hasConfig,
    cnAccount: config?.cn_user || '',
    globalAccount: config?.global_user || '',
    totalCnCount: totalCn,
    totalGlobalCount: totalGlobal,
  });
});

// Start server
async function start() {
  // Schedule sync at 08:00 and 16:00 Asia/Shanghai
  cron.schedule('0 8,16 * * *', () => {
    scheduledSync().catch(e => console.error('Scheduled sync error:', e));
  }, { timezone: 'Asia/Shanghai' });
  console.log('Scheduled sync: 08:00 and 16:00 Asia/Shanghai');

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[WebUI] http://0.0.0.0:${PORT}`);
  });
}

start().catch(e => {
  console.error('Failed to start:', e);
  process.exit(1);
});

// ============ Dashboard HTML (no login needed) ============

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>佳明运动数据同步</title>
<style>
*{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
body{background:#f0f2f5;min-height:100vh}
.header{background:linear-gradient(135deg,#1a1a2e,#16213e,#0f3460);color:#fff;padding:20px 30px;display:flex;justify-content:space-between;align-items:center}
.header h1{font-size:20px}
.container{max-width:900px;margin:0 auto;padding:30px 20px}
.card{background:#fff;border-radius:12px;padding:24px;margin-bottom:20px;box-shadow:0 2px 8px rgba(0,0,0,0.06)}
.card h3{font-size:16px;color:#333;margin-bottom:16px;display:flex;align-items:center;gap:8px}
.form-row{display:flex;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.form-row .field{flex:1;min-width:180px}
.form-row label{display:block;font-size:13px;color:#666;margin-bottom:4px;font-weight:500}
.form-row input{width:100%;padding:10px 12px;border:2px solid #e0e0e0;border-radius:8px;font-size:14px;transition:border-color .2s}
.form-row input:focus{outline:none;border-color:#0f3460}
.btn{padding:10px 24px;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;transition:all .2s}
.btn-primary{background:#0f3460;color:#fff}
.btn-primary:hover{opacity:0.9}
.btn-primary:disabled{background:#999;cursor:not-allowed}
.btn-success{background:#27ae60;color:#fff}
.btn-success:hover{opacity:0.9}
.btn-danger{background:#e74c3c;color:#fff}
.status-bar{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:16px}
.stat{padding:16px 20px;border-radius:10px;flex:1;min-width:120px;text-align:center}
.stat.cn{background:#e8f4fd;color:#0f3460}
.stat.global{background:#fef9e7;color:#7d6608}
.stat.sync{background:#e8f8f5;color:#1a7a5c}
.stat .num{font-size:22px;font-weight:700;display:block}
.stat .label{font-size:12px;opacity:0.8;margin-top:4px}
.hist-item{padding:10px 14px;border-left:3px solid #27ae60;margin-bottom:8px;background:#fafafa;border-radius:4px;font-size:13px}
.hist-item.fail{border-left-color:#e74c3c}
.hist-item .time{color:#999;font-size:12px}
.hist-item .msg{color:#333;margin-top:4px}
.hist-item .detail{color:#888;font-size:12px;margin-top:2px}
.alert{padding:12px 16px;border-radius:8px;margin-bottom:16px;font-size:14px}
.alert-info{background:#e8f4fd;color:#0f3460;border:1px solid #b8d4f0}
.alert-success{background:#d5f5e3;color:#1a7a5c;border:1px solid #a3d9b1}
.alert-danger{background:#fadbd8;color:#c0392b;border:1px solid #f5b7b1}
#toast{position:fixed;top:20px;right:20px;padding:14px 24px;border-radius:8px;color:#fff;font-size:14px;z-index:9999;transform:translateX(120%);transition:transform .4s;max-width:320px}
#toast.show{transform:translateX(0)}#toast.error{background:#e74c3c}#toast.success{background:#27ae60}
.loading{display:inline-block;width:16px;height:16px;border:2px solid #fff;border-top-color:transparent;border-radius:50%;animation:spin .8s linear infinite;vertical-align:middle;margin-right:6px}
@keyframes spin{to{transform:rotate(360deg)}}
</style>
</head>
<body>
<div id="toast"></div>
<div class="header">
  <h1>🏃 佳明运动数据同步</h1>
</div>
<div class="container">
  <div id="noConfigAlert" class="alert alert-info" style="display:none">
    ⚠️ 尚未配置佳明账号，请在下方填写并保存配置后开始同步。
  </div>

  <div class="card">
    <h3>📊 同步状态</h3>
    <div class="status-bar">
      <div class="stat cn"><span class="num" id="cnCount">0</span><span class="label">国区活动数</span></div>
      <div class="stat global"><span class="num" id="globalCount">0</span><span class="label">国际区活动数</span></div>
      <div class="stat sync"><span class="num" id="totalSyncs">0</span><span class="label">同步次数</span></div>
    </div>
    <button class="btn btn-success" id="syncBtn" onclick="doSync()">🔄 开始同步</button>
  </div>

  <div class="card">
    <h3>⚙️ 佳明账号配置</h3>
    <div class="form-row">
      <div class="field"><label>中国区账号 (connect.garmin.cn)</label><input id="cnAccount" placeholder="中国区邮箱"></div>
      <div class="field"><label>中国区密码</label><input id="cnPassword" type="password" placeholder="中国区密码"></div>
    </div>
    <div class="form-row">
      <div class="field"><label>国际区账号 (connect.garmin.com)</label><input id="globalAccount" placeholder="国际区邮箱"></div>
      <div class="field"><label>国际区密码</label><input id="globalPassword" type="password" placeholder="国际区密码"></div>
    </div>
    <button class="btn btn-primary" onclick="saveConfig()">💾 保存配置</button>
    <span id="configMsg" style="font-size:13px;margin-left:12px;color:#27ae60;display:none"></span>
  </div>

  <div class="card">
    <h3>📋 同步记录</h3>
    <div id="historyList"></div>
  </div>
</div>
<script>
function showToast(msg,type){var t=document.getElementById('toast');t.textContent=msg;t.className='toast '+type+' show';setTimeout(function(){t.className='toast'},3000)}

function api(path,method,body){var opts={method:method||'GET',headers:{'Content-Type':'application/json'}};if(body)opts.body=JSON.stringify(body);return fetch(path,opts).then(function(r){return r.json()})}

function loadStatus(){api('/api/status').then(function(d){if(d.error)return;var h=d.history||[];document.getElementById('totalSyncs').textContent=h.length;if(h.length>0){document.getElementById('cnCount').textContent=d.totalCnCount||0;document.getElementById('globalCount').textContent=d.totalGlobalCount||0}else{document.getElementById('cnCount').textContent='0';document.getElementById('globalCount').textContent='0'}
var noCfg=document.getElementById('noConfigAlert');if(!d.hasConfig){noCfg.style.display='block'}else{noCfg.style.display='none'}
if(d.cnAccount){document.getElementById('cnAccount').value=d.cnAccount}if(d.globalAccount){document.getElementById('globalAccount').value=d.globalAccount}
var list=document.getElementById('historyList');list.innerHTML='';if(h.length===0){list.innerHTML='<div style="color:#999;text-align:center;padding:20px">暂无同步记录</div>';return}
h.forEach(function(item){var cls='hist-item'+(item.success?'':' fail');var t=item.sync_time||'';var dur=item.duration?(item.duration/1000).toFixed(1)+'s':'';var counts='';if(item.cn_count||item.global_count){counts='国区'+item.cn_count+' 国际区'+item.global_count}
list.innerHTML+='<div class="'+cls+'"><div class="time">'+t+' '+(dur?'('+dur+')':'')+'</div><div class="msg">'+(item.success?'✅ ':'❌ ')+(item.message||'').split('\\n')[0]+'</div>'+(counts?'<div class="detail">'+counts+'</div>':'')+'</div>'})})}

function saveConfig(){var data={cn_user:document.getElementById('cnAccount').value.trim(),cn_password:document.getElementById('cnPassword').value,global_user:document.getElementById('globalAccount').value.trim(),global_password:document.getElementById('globalPassword').value};if(!data.cn_user||!data.cn_password||!data.global_user||!data.global_password){showToast('请填写所有账号密码','error');return}
api('/api/config','POST',data).then(function(d){if(d.error){showToast(d.error,'error')}else{showToast('配置已保存','success');document.getElementById('cnPassword').value='';document.getElementById('globalPassword').value='';loadStatus()}})}

function doSync(){var btn=document.getElementById('syncBtn');btn.disabled=true;btn.innerHTML='<span class="loading"></span> 同步中...';api('/api/sync','POST').then(function(d){if(d.error){showToast(d.error,'error')}else{showToast(d.message,'success')}loadStatus()}).catch(function(){showToast('同步请求失败','error')}).finally(function(){btn.disabled=false;btn.innerHTML='🔄 开始同步'})}

loadStatus();
</script>
</body>
</html>`;
