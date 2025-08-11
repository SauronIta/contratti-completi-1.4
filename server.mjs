import "dotenv/config";
import express from "express";
import fetch from "node-fetch";
import puppeteer from "puppeteer";

/* ====== CONFIG (Render/Locale) ====== */
const GLOBAL = {
  POLL_SECONDS: +(process.env.POLL_SECONDS || 60),
  HEADLESS: (process.env.HEADLESS || "true").toLowerCase() === "true",
  // Hardcoded + override via env se impostato su Render
  DISCORD_WEBHOOK: (process.env.DISCORD_WEBHOOK || "https://discord.com/api/webhooks/1403387753466564608/OFmG1VfeAAAro7lmsjJoL04-4-cgltnIK-Le2RLQCzCDpRjNXUYOAgLt-5xG18lz2yRq").trim(),
  ALERT_COOLDOWN_SEC: +(process.env.ALERT_COOLDOWN_SEC || 90),
};

const app = express();

/* ====== STORE ====== */
const items = new Map();
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
function addItem({ name, url, faction, enabled = true }) {
  const it = { id:newId(), name, url, faction, enabled, lastCheck:null, alerts:0, buyHash:null, lastBuyCount:0, lastAlertAt:0 };
  items.set(it.id, it); return it;
}

/* ====== UTILS ====== */
const nowSec = () => Math.floor(Date.now()/1000);
const hashString = (s)=>{ let h=0; for(let i=0;i<s.length;i++) h=(h*31 + s.charCodeAt(i))|0; return (h>>>0).toString(16); };
const normalizeNum = (x)=>{ const f=parseFloat(String(x).replace(",", ".")); return Number.isFinite(f)? +f.toFixed(10): null; };
const looksLikeMarketUrl = (u)=> /(orderbook|order-book|book|orders|bids?|buy)/i.test(u);

/* ====== PARSE JSON BUY ====== */
function extractBuysFromJson(data){
  const buys=[];
  const scan=(node)=>{
    if(!node) return;
    if(Array.isArray(node)) return node.forEach(scan);
    if(typeof node==="object"){
      const keys = Object.keys(node).map(k=>k.toLowerCase());
      const get=(names)=>{ for(const k of keys) for(const n of names){ if(k===n || k.endsWith("_"+n) || k.includes(n)) return node[Object.keys(node)[keys.indexOf(k)]]; } return undefined; };
      const price = normalizeNum(get(["price","p","bid","bestbid"]));
      const qty   = normalizeNum(get(["quantity","qty","q","amount","size"]));
      const side  = String(get(["side","type","order_type"]) ?? "").toLowerCase();
      if(price!==null && qty!==null && (!side || /buy|bid/.test(side))) buys.push({price, qty});
      for(const v of Object.values(node)) scan(v);
    }
  };
  scan(data);
  buys.sort((a,b)=>b.price-a.price);
  const top = buys.slice(0,15);
  const sig = top.map(o=>`${o.price.toFixed(8)}|${o.qty.toFixed(8)}`).join("\n");
  return { list: top, signature: sig ? hashString(sig): "" };
}

/* ====== SNAPSHOT (Puppeteer) ====== */
async function snapshotNetwork(url){
  const browser = await puppeteer.launch({
    headless: GLOBAL.HEADLESS,
    args: ["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage"]
  });
  const page = await browser.newPage();
  const jsonTexts = [];

  page.on("response", async (resp)=>{
    try{
      const ct = resp.headers()["content-type"] || "";
      const u  = resp.url();
      if(!ct?.includes("application/json")) return;
      if(!looksLikeMarketUrl(u)) return;
      const t = await resp.text();
      jsonTexts.push(t);
    }catch{}
  });

  await page.goto(url, { waitUntil:"domcontentloaded", timeout:60000 });
  await page.waitForTimeout(4500);
  await browser.close();

  let signatures=[], totalBuyCount=0;
  for(const t of jsonTexts){
    try{
      const data = JSON.parse(t);
      const { list, signature } = extractBuysFromJson(data);
      if(signature){ signatures.push(signature); totalBuyCount += list.length; }
    }catch{}
  }
  return { buySignatures: signatures, buyCount: totalBuyCount };
}

/* ====== DISCORD ====== */
function factionEmojiAndColor(tag){
  const s = String(tag||"").toLowerCase();
  if(s.includes("oni"))   return { emoji:"🔵", color:0x3498db };
  if(s.includes("ustur")) return { emoji:"🟡", color:0xf1c40f };
  if(s.includes("mud"))   return { emoji:"🔴", color:0xe74c3c };
  return { emoji:"⚪", color:0x95a5a6 };
}
async function sendDiscordEmbed({ item, diff, buyCount }){
  if(!GLOBAL.DISCORD_WEBHOOK) return;
  const { emoji, color } = factionEmojiAndColor(item.faction || item.name);
  try{
    const r = await fetch(GLOBAL.DISCORD_WEBHOOK, {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({
        username: `${emoji} ${item.faction || ""} ${item.name}`.trim(),
        embeds:[{
          title: `${emoji} ${item.name} aggiornato!`,
          description: `Fazione: ${item.faction || "n/a"}\nBUY rows: ${item.lastBuyCount} → ${buyCount} (${diff>=0? "+"+diff: diff})\n${item.url}`,
          url: item.url,
          color
        }]
      })
    });
    if(!(r.status===204 || r.ok)){
      const t = await r.text().catch(()=>"(no body)");
      console.log("[discord] fail", r.status, t.slice(0,200));
    }
  }catch(e){ console.log("[discord] error", e); }
}

/* ====== CHECK ====== */
async function checkItem(item){
  if(!item.enabled) return;
  const { buySignatures, buyCount } = await snapshotNetwork(item.url);
  item.lastCheck = new Date().toISOString();
  if(buySignatures.length===0) return;
  const combinedHash = hashString(buySignatures.join("|"));
  if(item.buyHash && item.buyHash !== combinedHash){
    if(nowSec() - item.lastAlertAt >= GLOBAL.ALERT_COOLDOWN_SEC){
      item.alerts++; item.lastAlertAt = nowSec();
      const diff = buyCount - item.lastBuyCount;
      await sendDiscordEmbed({ item, diff, buyCount });
    }
  }
  item.buyHash = combinedHash;
  item.lastBuyCount = buyCount;
}

/* ====== SCHEDULER ====== */
function startScheduler(){
  (async function loop(){
    while(true){
      const active = Array.from(items.values()).filter(i=>i.enabled);
      for(const it of active){
        try{ await checkItem(it); }catch(e){ console.log("check error:", it.name, e); }
        await new Promise(r=>setTimeout(r, 800));
      }
      await new Promise(r=>setTimeout(r, Math.max(5, GLOBAL.POLL_SECONDS)*1000 ));
    }
  })();
}

/* ====== ITEMS (Oni/Mud/Ustur) ====== */
// Oni
addItem({ name:"Oni Infrastructure Contract", faction:"Oni", enabled:true, url:"https://atlas.eveeye.com/?market&markets=2&item=oicT4ECU7nuPBZD2HUg8sb9nG4MDXWaE8vAnzwzXqcg&currency=ATLAS&chart=area" });
addItem({ name:"Oni Contract Vaors Order", faction:"Oni", enabled:true, url:"https://atlas.eveeye.com/?market&markets=2&item=oiC26XFt8HR1xzw3Y6WJ9wMTdtY1g9k1mthMqwRAn1X&currency=ATLAS&chart=area" });
addItem({ name:"Oni Quantum Nodes", faction:"Oni", enabled:true, url:"https://atlas.eveeye.com/?market&markets=2&item=ic3AfsMFGKjkftEkpZLLdCGHmSQX5RwH92zhXUZVNCW&currency=ATLAS&chart=area" });
addItem({ name:"Oni Starpath Cells", faction:"Oni", enabled:true, url:"https://atlas.eveeye.com/?market&markets=2&item=ic3BNHDBzoW8suW4q9a9qt5PkK7D38T4raGDc1gyuRh&currency=ATLAS&chart=area" });
// Mud
addItem({ name:"Mud Quantum Nodes", faction:"Mud", enabled:true, url:"https://atlas.eveeye.com/?market&markets=1&item=ic3AfsMFGKjkftEkpZLLdCGHmSQX5RwH92zhXUZVNCW&currency=ATLAS&chart=area" });
addItem({ name:"Mud Starpath Cells", faction:"Mud", enabled:true, url:"https://atlas.eveeye.com/?market&markets=1&item=ic3BNHDBzoW8suW4q9a9qt5PkK7D38T4raGDc1gyuRh&currency=ATLAS&chart=area" });
addItem({ name:"Mud Gotti's Favor", faction:"Mud", enabled:true, url:"https://atlas.eveeye.com/?market&markets=1&item=mic2AcEbMAjxoYGWaobvTMKzzNraSRVFaDaKEM2YrTD&currency=ATLAS&chart=area" });
addItem({ name:"Mud Infrastructure Contract", faction:"Mud", enabled:true, url:"https://atlas.eveeye.com/?market&markets=1&item=mic9ZayXBs7x3T6qgM2VskuaWFC8egCQBkTHcy8BoPM&currency=ATLAS&chart=area" });
// Ustur
addItem({ name:"Ustur Opo's Request", faction:"Ustur", enabled:true, url:"https://atlas.eveeye.com/?market&markets=3&item=uiC2QNxpUxu1VqFefrbN6eDucaW2g9YnB4EZosMQeec&currency=ATLAS&chart=area" });
addItem({ name:"Ustur Infrastructure Contract", faction:"Ustur", enabled:true, url:"https://atlas.eveeye.com/?market&markets=3&item=uicF2zhVoZguiFbr2KWp3kFBYwezs6HZqMzQfLbXw1A&currency=ATLAS&chart=area" });
addItem({ name:"Ustur Quantum Nodes", faction:"Ustur", enabled:true, url:"https://atlas.eveeye.com/?market&markets=3&item=ic3AfsMFGKjkftEkpZLLdCGHmSQX5RwH92zhXUZVNCW&currency=ATLAS&chart=area" });
addItem({ name:"Ustur Starpath Cells", faction:"Ustur", enabled:true, url:"https://atlas.eveeye.com/?market&markets=3&item=ic3BNHDBzoW8suW4q9a9qt5PkK7D38T4raGDc1gyuRh&currency=ATLAS&chart=area" });

/* ====== HEALTH + HOME ====== */
app.get("/health", (_req, res) => res.status(200).send("OK"));
app.get("/", (_req, res) => {
  const rows = Array.from(items.values()).map(i=>`
    <tr>
      <td>${i.faction || "-"}</td>
      <td>${i.name}</td>
      <td><a href="${i.url}" target="_blank">apri</a></td>
      <td>${i.enabled ? "ATTIVO":"OFF"}</td>
      <td>${i.lastCheck ? new Date(i.lastCheck).toLocaleTimeString() : "-"}</td>
      <td>${i.alerts}</td>
    </tr>`).join("");
  res.setHeader("Content-Type","text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta charset="utf-8"/>
  <title>Star Atlas Monitor</title>
  <style>body{font-family:system-ui,Arial;padding:20px;background:#0b0f17;color:#e6e6e6}table{border-collapse:collapse;width:100%}th,td{border:1px solid #334;padding:8px}a{color:#6cf}h1{margin:0 0 12px}.muted{color:#9aa}</style></head>
  <body><h1>Star Atlas Monitor</h1><div class="muted">Polling ogni ${GLOBAL.POLL_SECONDS}s • <a href="/health">/health</a></div>
  <table><thead><tr><th>Fazione</th><th>Nome</th><th>Link</th><th>Status</th><th>Ultimo check</th><th>Alert</th></tr></thead><tbody>${rows}</tbody></table>
  </body></html>`);
});

/* ====== START ====== */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(new Date().toISOString(), "Server on :"+PORT);
  setTimeout(startScheduler, 1500);
});