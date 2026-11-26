/** Spatial-frequency decomposition for the depth view.
 * An image is split, via a 2D FFT, into a colour low-pass base and a few
 * luminance detail bands whose radial masks sum to one, so base + bands
 * reconstructs the picture (chroma stays low-pass, as in JPEG).
 * The kernel is self-contained so it can run inside a blob Worker.
 */
export type SpectralResult={w:number;h:number;edges:number[];base:Uint8ClampedArray;bands:Float32Array[];scales:number[];spectrum:Float32Array};

function kernel(){
 const twiddles=new Map<number,{cos:Float32Array;sin:Float32Array;rev:Uint32Array}>();
 const table=(n:number)=>{
  let t=twiddles.get(n);if(t)return t;
  const cos=new Float32Array(n/2),sin=new Float32Array(n/2),rev=new Uint32Array(n),bits=Math.log2(n);
  for(let i=0;i<n/2;i++){cos[i]=Math.cos(2*Math.PI*i/n);sin[i]=Math.sin(2*Math.PI*i/n);}
  for(let i=0;i<n;i++){let r=0;for(let b=0;b<bits;b++)r=(r<<1)|((i>>b)&1);rev[i]=r;}
  t={cos,sin,rev};twiddles.set(n,t);return t;
 };
 // In-place iterative radix-2 FFT over a strided line.
 const line=(re:Float32Array,im:Float32Array,offset:number,stride:number,n:number,inverse:boolean,sr:Float32Array,si:Float32Array)=>{
  const {cos,sin,rev}=table(n);
  for(let i=0;i<n;i++){const j=offset+rev[i]*stride;sr[i]=re[j];si[i]=im[j];}
  for(let size=2;size<=n;size<<=1){
   const half=size>>1,step=n/size;
   for(let start=0;start<n;start+=size)for(let k=0;k<half;k++){
    const c=cos[k*step],s=inverse?sin[k*step]:-sin[k*step];
    const a=start+k,b=a+half,tr=sr[b]*c-si[b]*s,ti=sr[b]*s+si[b]*c;
    sr[b]=sr[a]-tr;si[b]=si[a]-ti;sr[a]+=tr;si[a]+=ti;
   }
  }
  const scale=inverse?1/n:1;
  for(let i=0;i<n;i++){const j=offset+i*stride;re[j]=sr[i]*scale;im[j]=si[i]*scale;}
 };
 const fft2=(re:Float32Array,im:Float32Array,w:number,h:number,inverse:boolean)=>{
  const sr=new Float32Array(Math.max(w,h)),si=new Float32Array(Math.max(w,h));
  for(let y=0;y<h;y++)line(re,im,y*w,1,w,inverse,sr,si);
  for(let x=0;x<w;x++)line(re,im,x,w,h,inverse,sr,si);
 };
 const smooth=(a:number,b:number,x:number)=>{const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t);};
 return function decompose(rgba:Uint8ClampedArray,w:number,h:number,edges:number[]){
  const n=w*h,count=edges.length;
  // Cumulative low-pass masks in log-frequency; consecutive differences form a partition of unity.
  const lowpass=edges.map(()=>new Float32Array(n));
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
   const fx=(x<w/2?x:x-w)/w,fy=(y<h/2?y:y-h)/h,r=Math.hypot(fx,fy),i=y*w+x;
   const octave=r>0?Math.log2(r):-99;
   edges.forEach((edge,k)=>{const e=Math.log2(edge);lowpass[k][i]=1-smooth(e-.5,e+.5,octave);});
  }
  const channels=[0,1,2].map(c=>{const re=new Float32Array(n),im=new Float32Array(n);for(let i=0;i<n;i++)re[i]=rgba[i*4+c]/255;fft2(re,im,w,h,false);return {re,im};});
  const lumRe=new Float32Array(n),lumIm=new Float32Array(n);
  for(let i=0;i<n;i++){
   lumRe[i]=channels[0].re[i]*.299+channels[1].re[i]*.587+channels[2].re[i]*.114;
   lumIm[i]=channels[0].im[i]*.299+channels[1].im[i]*.587+channels[2].im[i]*.114;
  }
  // Log-magnitude spectrum, centred, with the DC spike tamed so the structure shows.
  const spectrum=new Float32Array(n);let peak=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
   const i=y*w+x,v=Math.log(1+Math.hypot(lumRe[i],lumIm[i])),sx=(x+w/2)%w,sy=(y+h/2)%h;
   spectrum[sy*w+sx]=v;if(i)peak=Math.max(peak,v);
  }
  for(let i=0;i<n;i++)spectrum[i]=Math.min(1,spectrum[i]/(peak||1));
  const base=new Uint8ClampedArray(n*4);
  channels.forEach(({re,im},c)=>{
   const r=new Float32Array(n),m=new Float32Array(n);
   for(let i=0;i<n;i++){r[i]=re[i]*lowpass[0][i];m[i]=im[i]*lowpass[0][i];}
   fft2(r,m,w,h,true);
   for(let i=0;i<n;i++)base[i*4+c]=r[i]*255;
  });
  for(let i=0;i<n;i++)base[i*4+3]=255;
  const bands:Float32Array[]=[],scales:number[]=[];
  for(let k=1;k<=count;k++){
   const r=new Float32Array(n),m=new Float32Array(n);
   for(let i=0;i<n;i++){const mask=(k<count?lowpass[k][i]:1)-lowpass[k-1][i];r[i]=lumRe[i]*mask;m[i]=lumIm[i]*mask;}
   fft2(r,m,w,h,true);
   let energy=0,top=0;for(let i=0;i<n;i++){energy+=r[i]*r[i];top=Math.max(top,Math.abs(r[i]));}
   // Scale to a few standard deviations, so detail bands read without one spike dominating.
   const scale=Math.max(1e-4,Math.min(top,Math.sqrt(energy/n)*3.2));
   bands.push(r);scales.push(scale);
  }
  return {w,h,edges,base,bands,scales,spectrum};
 };
}

type Decompose=(rgba:Uint8ClampedArray,w:number,h:number,edges:number[])=>SpectralResult;
let worker:Worker|null|undefined,local:Decompose|undefined,sequence=0;
const pending=new Map<number,(result:SpectralResult)=>void>();
function getWorker(){
 if(worker!==undefined)return worker;
 try{
  const source=`const decompose=(${kernel.toString()})();self.onmessage=e=>{const {id,data,w,h,edges}=e.data;const r=decompose(data,w,h,edges);self.postMessage({id,result:r},[r.base.buffer,r.spectrum.buffer,...r.bands.map(b=>b.buffer)]);};`;
  const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
  worker=new Worker(url);URL.revokeObjectURL(url);
  worker.onmessage=(e:MessageEvent<{id:number;result:SpectralResult}>)=>{const done=pending.get(e.data.id);pending.delete(e.data.id);done?.(e.data.result);};
  worker.onerror=()=>{worker?.terminate();worker=null;const waiting=[...pending.values()];pending.clear();if(waiting.length)console.warn('spectral worker unavailable',waiting.length);};
 }catch{worker=null;}
 return worker;
}
/** Decomposes off the main thread when Workers are available. */
export function decompose(rgba:Uint8ClampedArray,w:number,h:number,edges:number[]):Promise<SpectralResult>{
 const target=getWorker();
 if(!target){
  local??=kernel() as unknown as Decompose;
  return new Promise(resolve=>setTimeout(()=>resolve(local!(rgba,w,h,edges)),0));
 }
 return new Promise(resolve=>{const id=++sequence;pending.set(id,resolve);target.postMessage({id,data:rgba,w,h,edges},[rgba.buffer]);});
}

// Shared band palette, used for the frames of each frequency layer.
export const bandHues:[number,number,number][]=[[124,108,255],[54,201,240],[114,231,173],[255,236,196]];
export const bandEdges=[.035,.075,.15,.3];
export const spectralKernel=kernel;
