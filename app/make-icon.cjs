// One-off: renders build/icon.png (1024) with Electron's own renderer. Run: ./node_modules/.bin/electron app/make-icon.cjs
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const html = `<!doctype html><body style="margin:0;background:transparent;overflow:hidden"><style>canvas{display:block}</style>
<canvas id=c width=1024 height=1024></canvas><script>
const c=document.getElementById('c'),x=c.getContext('2d');
// squircle-ish tile (macOS icon grid: 824px tile centred in 1024)
const r=185,X=100,Y=100,W=824;
x.beginPath();x.roundRect(X,Y,W,W,r);x.clip();
const g=x.createLinearGradient(0,Y,0,Y+W);g.addColorStop(0,'#1b1e24');g.addColorStop(1,'#0b0c0f');x.fillStyle=g;x.fillRect(X,Y,W,W);
// particle ribbons echoing the site: blue lower-left, warm upper-right
let s=7;const rnd=()=>(s=(s*16807)%2147483647)/2147483647;const gs=()=>(rnd()+rnd()+rnd()-1.5)/1.5;
function ribbon(n,col,f){for(let i=0;i<n;i++){const u=rnd(),[px,py,th]=f(u),k=gs();x.fillStyle=col+(0.25+rnd()*0.55)+')';x.fillRect(px+k*th*0.6,py+k*th,2.6,2.6);}}
ribbon(5200,'rgba(110,150,215,',u=>[X-40+u*560,Y+W-30-u*300-Math.sin(u*6)*30,14+u*80]);
ribbon(4200,'rgba(232,150,100,',u=>[X+W-420+u*480,Y+300-u*270+Math.sin(u*5)*26,12+(1-u)*u*300*0.5]);
// A mark
x.fillStyle='#f7f8fa';x.beginPath();
x.moveTo(512,262);x.lineTo(700,740);x.lineTo(610,740);x.lineTo(572,640);x.lineTo(452,640);x.lineTo(414,740);x.lineTo(324,740);x.closePath();
x.moveTo(512,392);x.lineTo(477,568);x.lineTo(547,568);x.closePath();x.fill('evenodd');
</script>`;
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1024, height: 1024, show: false, transparent: true, frame: false, webPreferences: { offscreen: true } });
  await w.loadURL("data:text/html;base64," + Buffer.from(html).toString("base64"));
  await new Promise((r) => setTimeout(r, 600));
  const img = await w.webContents.capturePage();
  fs.writeFileSync(path.join(__dirname, "..", "build", "icon.png"), img.toPNG());
  app.exit(0);
});
