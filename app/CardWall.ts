import * as THREE from 'three';
import {withinDiveWindow} from './renderQuality';
import {cardPlacement} from './FieldObjects';
import {bandHues} from './spectral';

/** Project cards for depth mode, drawn in WebGL. Each card is a glass back, its text rasterised once to a
 * texture, and the preview split into spatial-frequency layers on the GPU: a blur pyramid read from the
 * preview's mipmaps, with each layer alpha-matted so the stack composites source-over back to the photo.
 * Layers move in depth only: layer k at k times a shared fundamental, z = A(1-cos(2πkt/T + φ))/2, so a
 * card's planes meet flat at the node every T. On entry they first spring apart, coarse to fine. */
const fundamental=27.5,amplitudes=[10,27,44,61,78],cardDepth=-280,cardPitch=9*Math.PI/180,textDepth=40;
// Blur of pyramid levels 0-3 as mip levels for a 256px-tall preview; level 4 is the photo itself.
const levelLods=[4.2,3.2,2.2,1.1];

const vertex=`
uniform float uTime,uAmount,uMotion,uAmp,uHarmonic,uPhase,uEntry,uLayer,uPeel;
varying vec2 vUv;
varying float vFlash;
void main(){
 vUv=uv;vec3 p=position;
 float harmonic=uAmp*(1.-cos(6.2831853*uHarmonic*uTime/${fundamental.toFixed(1)}+uPhase))*.5;
 // Entry: each layer springs out (with a little overshoot), coarse first, then eases into the harmonic.
 float x=uEntry-uLayer*.03,spring=x<=0.?0.:1.-exp(-12.*x)*cos(18.*x);
 float peel=(20.+26.*uLayer)*spring*uPeel,settle=smoothstep(.3,.62,x);
 p.z+=mix(peel,harmonic,settle)*uAmount*uMotion;
 vFlash=x>0.?exp(-pow((x-.08)*14.,2.))*uMotion:0.;
 gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
}`;
// Glass panel: tinted gradient, faint scanlines, lit edge and corner brackets.
const backFragment=`
uniform float uAmount;uniform vec2 uSize;
varying vec2 vUv;
void main(){
 vec2 px=vUv*uSize,edge=min(px,uSize-px);
 vec3 c=mix(mix(vec3(.05,.165,.227),vec3(.04,.07,.15),smoothstep(0.,.55,1.-vUv.y)),vec3(.1,.05,.18),smoothstep(.55,1.,1.-vUv.y));
 float a=mix(.8,.75,vUv.y);
 c+=vec3(.54,.84,1.)*.03*step(3.,mod(px.y,4.));
 float border=1.-smoothstep(.5,1.5,min(edge.x,edge.y));
 c=mix(c,vec3(.44,.85,1.),border*.25);a=max(a,border*.25);
 bool corner=(edge.x<18.&&edge.y<1.5)||(edge.y<18.&&edge.x<1.5);
 if(corner){c=vUv.y>.5?vec3(.56,.9,1.):vec3(.96,.39,.58);a=1.;}
 gl_FragColor=vec4(c,a*uAmount);
}`;
// Shaders work in display (sRGB) values throughout, like the page, so the layer mattes composite exactly.
// The copy plane also carries the entry's scan line, so it sweeps over the whole card.
const copyFragment=`
uniform sampler2D uMap;uniform float uAmount,uEntry,uMotion;
varying vec2 vUv;
void main(){
 vec4 c=texture2D(uMap,vec2(vUv.x,1.-vUv.y));
 float scan=exp(-pow((1.-vUv.y-(uEntry-.03)/.3)*30.,2.))*uMotion*step(0.,uEntry);
 c=vec4(mix(c.rgb,vec3(.6,.95,1.),scan*.8),max(c.a,scan*.5));
 gl_FragColor=vec4(c.rgb,c.a*uAmount);
}`;
const layerFragment=`
uniform sampler2D uImage;uniform vec4 uLods;uniform vec2 uTexel,uSize;
uniform float uAmount,uLayer,uOutline;uniform vec3 uHue;
varying vec2 vUv;
varying float vFlash;
// A 3x3 tent over the chosen mip level hides the mip chain's blockiness.
vec3 level(float k,vec2 st){
 if(k>3.5)return textureLod(uImage,st,0.).rgb;
 float lod=uLods[int(k)];vec2 o=uTexel*exp2(lod);vec3 sum=vec3(0.);
 for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++)sum+=textureLod(uImage,st+vec2(x,y)*o,lod).rgb*float((2-abs(x))*(2-abs(y)));
 return sum/16.;
}
void main(){
 vec2 st=vec2(vUv.x,1.-vUv.y);
 vec3 to=level(uLayer,st),colour=to;float alpha=1.;
 if(uLayer>.5){
  // The least opacity that steps the reconstruction so far (level k-1) to level k, and the colour that does it.
  vec3 from=level(uLayer-1.,st),d=to-from;
  vec3 need=mix(-d/max(from,1e-4),d/max(1.-from,1e-4),step(0.,d));
  alpha=clamp(max(need.r,max(need.g,need.b)),0.,1.);
  colour=alpha>0.?clamp(from+d/alpha,0.,1.):from;
 }
 vec2 px=vUv*uSize,edge=min(px,uSize-px);
 float frame=(1.-smoothstep(.5,1.5,min(edge.x,edge.y)))*min(1.,uOutline+vFlash*1.5);
 colour=mix(colour,uHue,frame*.6)+uHue*vFlash*.15*(uLayer>.5?1.:0.);alpha=max(alpha,frame*.55);
 gl_FragColor=vec4(colour,alpha*uAmount);
}`;

type Card={node:HTMLElement;left:number;top:number;width:number;height:number;place:ReturnType<typeof cardPlacement>;phase:number;group:THREE.Group|null;building:boolean;built?:Promise<void>;entry:{value:number};delay:number};

/** Rasterises a card's copy, borders and icons to a canvas at its laid-out positions, without the preview. */
async function rasteriseCard(node:HTMLElement,scale:number){
 const bounds=node.getBoundingClientRect(),canvas=document.createElement('canvas');
 canvas.width=Math.ceil(bounds.width*scale);canvas.height=Math.ceil(bounds.height*scale);
 const context=canvas.getContext('2d')!;context.scale(scale,scale);
 const preview=node.querySelector('.gallery-preview');
 for(const element of node.querySelectorAll<HTMLElement>('*')){
  if(preview?.contains(element))continue;
  const css=getComputedStyle(element),rect=element.getBoundingClientRect(),x=rect.left-bounds.left,y=rect.top-bounds.top;
  if(parseFloat(css.borderTopWidth)>0){context.fillStyle=css.borderTopColor;context.fillRect(x,y,rect.width,parseFloat(css.borderTopWidth));}
  if(parseFloat(css.borderBottomWidth)>0){context.fillStyle=css.borderBottomColor;context.fillRect(x,y+rect.height-parseFloat(css.borderBottomWidth),rect.width,parseFloat(css.borderBottomWidth));}
 }
 // Words are drawn where the browser laid them out, so wrapping and spacing match the page.
 const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT),range=document.createRange();
 for(let text=walker.nextNode() as Text|null;text;text=walker.nextNode() as Text|null){
  const parent=text.parentElement;if(!parent||preview?.contains(parent))continue;
  const css=getComputedStyle(parent),upper=css.textTransform==='uppercase';
  context.font=css.font;context.fillStyle=parent.closest('.gallery-date')?'#84d8ef':css.color;context.textBaseline='middle';
  (context as CanvasRenderingContext2D&{letterSpacing:string}).letterSpacing=css.letterSpacing==='normal'?'0px':css.letterSpacing;
  for(const match of text.data.matchAll(/\S+/g)){
   range.setStart(text,match.index!);range.setEnd(text,match.index!+match[0].length);
   const rect=range.getClientRects()[0];if(!rect)continue;
   context.fillText(upper?match[0].toUpperCase():match[0],rect.left-bounds.left,rect.top-bounds.top+rect.height/2);
  }
 }
 // Icons (link arrows) go through an image of their markup, in their computed colour.
 await Promise.all([...node.querySelectorAll<SVGSVGElement>('svg')].filter(svg=>!preview?.contains(svg)).map(svg=>new Promise<void>(resolve=>{
  const rect=svg.getBoundingClientRect(),copy=svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute('xmlns','http://www.w3.org/2000/svg');copy.setAttribute('color',getComputedStyle(svg).color);
  const image=new Image();image.onload=()=>{context.drawImage(image,rect.left-bounds.left,rect.top-bounds.top,rect.width,rect.height);resolve();};image.onerror=()=>resolve();
  image.src=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
 })));
 // Previews without an image (film cards) are flat, so they are painted with the copy.
 if(preview&&!preview.querySelector('img')){
  const css=getComputedStyle(preview),rect=preview.getBoundingClientRect();
  context.fillStyle=css.backgroundColor;context.fillRect(rect.left-bounds.left,rect.top-bounds.top,rect.width,rect.height);
  const label=preview.querySelector('span');
  if(label){const lcss=getComputedStyle(label),lrect=label.getBoundingClientRect();context.font=lcss.font;context.fillStyle=lcss.color;context.textBaseline='middle';context.fillText(label.textContent??'',lrect.left-bounds.left,lrect.top-bounds.top+lrect.height/2);}
 }
 return canvas;
}

/** Draws the preview with its page framing (cover or contain) onto a power-of-two canvas for mipmapping. */
function framePreview(image:HTMLImageElement,fit:'cover'|'contain',aspect:number,h:number){
 const w=2**Math.round(Math.log2(h*aspect)),canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
 const context=canvas.getContext('2d')!,iw=image.naturalWidth,ih=image.naturalHeight;
 // Piece units: aspect x 1; shown at the piece's size the canvas unstretches.
 if(fit==='contain'){
  context.fillStyle='#10201d';context.fillRect(0,0,w,h);
  const pad=25/220,scale=Math.min((aspect-pad*2)/iw,(1-pad*2)/ih),dw=iw*scale,dh=ih*scale;
  context.drawImage(image,(aspect-dw)/2*w/aspect,(1-dh)/2*h,dw*w/aspect,dh*h);
 }else{
  const scale=Math.max(aspect/iw,1/ih),dw=iw*scale,dh=ih*scale;
  context.drawImage(image,(aspect-dw)/2*w/aspect,(1-dh)/2*h,dw*w/aspect,dh*h);
 }
 return canvas;
}

export function createCardWall(constrained:boolean){
 const group=new THREE.Group(),plane=new THREE.PlaneGeometry(1,1);
 const time={value:0},amount={value:0},motion={value:1};
 const textures:THREE.Texture[]=[],materials:THREE.ShaderMaterial[]=[];
 let cards:Card[]=[],width=1,height=1,disposed=false,entryClock=0,idle=0,renderer:THREE.WebGLRenderer|null=null;
 // Textures go to the GPU as they are made, off the first dive's critical path.
 const upload=(texture:THREE.Texture)=>{textures.push(texture);renderer?.initTexture(texture);};
 const material=(fragmentShader:string,uniforms:Record<string,THREE.IUniform>,entry:{value:number})=>{
  const result=new THREE.ShaderMaterial({uniforms:{uTime:time,uAmount:amount,uMotion:motion,uEntry:entry,uAmp:{value:0},uHarmonic:{value:1},uPhase:{value:0},uLayer:{value:0},uPeel:{value:0},...uniforms},vertexShader:vertex,fragmentShader,transparent:true,depthTest:true,depthWrite:false,side:THREE.DoubleSide});
  materials.push(result);return result;
 };
 const mesh=(target:THREE.Group,mat:THREE.ShaderMaterial,x:number,y:number,w:number,h:number,z:number,order:number)=>{
  const result=new THREE.Mesh(plane,mat);result.position.set(x,y,z);result.scale.set(w,h,1);result.renderOrder=order;result.frustumCulled=false;target.add(result);return result;
 };
 const build=(card:Card)=>{card.built=buildCard(card);return card.built;};
 const buildCard=async(card:Card)=>{
  card.building=true;
  const {node,width:w,height:h,phase,entry}=card,target=new THREE.Group();target.rotation.order='YXZ';
  mesh(target,material(backFragment,{uSize:{value:new THREE.Vector2(w,h)}},entry),0,0,w,h,0,0);
  // The glass back shows straight away; copy and preview layers join it when ready.
  card.group=target;group.add(target);
  const canvas=await rasteriseCard(node,Math.min(1.5,devicePixelRatio)*(constrained?.75:1));if(disposed)return;
  const copy=new THREE.CanvasTexture(canvas);copy.flipY=false;copy.generateMipmaps=false;copy.minFilter=THREE.LinearFilter;upload(copy);
  mesh(target,material(copyFragment,{uMap:{value:copy}},entry),0,0,w,h,textDepth,7);
  const preview=node.querySelector<HTMLElement>('.gallery-preview'),image=preview?.querySelector('img');
  if(!preview||!image)return;
  try{if(!image.complete||!image.naturalWidth)await image.decode();}catch{return;}
  if(disposed)return;
  const box=preview.getBoundingClientRect(),outer=node.getBoundingClientRect();
  const x=box.left-outer.left+box.width/2-w/2,y=h/2-(box.top-outer.top+box.height/2);
  // One mipmapped texture per preview; every frequency layer is derived from it in the shader.
  const size=constrained?256:512,framed=framePreview(image,preview.classList.contains('gallery-preview-contain')?'contain':'cover',box.width/box.height,size);
  const texture=new THREE.CanvasTexture(framed);texture.flipY=false;texture.generateMipmaps=true;texture.minFilter=THREE.LinearMipmapLinearFilter;texture.magFilter=THREE.LinearFilter;upload(texture);
  const shift=Math.log2(size/256),lods=new THREE.Vector4(...levelLods.map(lod=>lod+shift) as [number,number,number,number]);
  const texel=new THREE.Vector2(1/framed.width,1/framed.height);
  for(let k=0;k<5;k++){
   const [r,g,b]=k?bandHues[(k-1)%bandHues.length]:[114,231,173],hue=new THREE.Color().setRGB(r/255,g/255,b/255,THREE.LinearSRGBColorSpace);
   // Layers sit just above the back, stacked back to front; the photo is the composite at the node.
   const layer=mesh(target,material(layerFragment,{uImage:{value:texture},uLods:{value:lods},uTexel:{value:texel},uOutline:{value:k?1:.4},uHue:{value:hue},uSize:{value:new THREE.Vector2(box.width,box.height)}},entry),x,y,box.width,box.height,.5+k*.05,1+k);
   const uniforms=(layer.material as THREE.ShaderMaterial).uniforms;
   uniforms.uAmp.value=amplitudes[k];uniforms.uHarmonic.value=k+1;uniforms.uPhase.value=phase;uniforms.uLayer.value=k;uniforms.uPeel.value=1;
  }
 };
 const layout=()=>{
  const nodes=[...document.querySelectorAll<HTMLElement>('.project-grid [data-field-card]')];
  const known=new Map(cards.map(card=>[card.node,card]));
  const measured=nodes.map(node=>{const rect=node.getBoundingClientRect();return {node,left:rect.left,top:rect.top+window.scrollY,width:rect.width,height:rect.height};});
  const firstTop=Math.min(...measured.map(card=>card.top));
  const next:Card[]=measured.map(m=>{
   const old=known.get(m.node);
   // A card whose size changed is rebuilt; its position alone only moves the group.
   if(old&&Math.abs(old.width-m.width)<1&&Math.abs(old.height-m.height)<1){known.delete(m.node);return {...old,...m,place:cardPlacement(m.left,m.width,m.top,firstTop,width)};}
   return {...m,place:cardPlacement(m.left,m.width,m.top,firstTop,width),phase:Math.random()*Math.PI*2,group:null,building:false,entry:{value:0},delay:0};
  });
  known.forEach(card=>{if(card.group)group.remove(card.group);});
  cards=next;
 };
 const schedule=(task:()=>void):number=>typeof requestIdleCallback==='function'?requestIdleCallback(task,{timeout:2000}):globalThis.setTimeout(task,200) as unknown as number;
 const camera=new THREE.Vector3();
 return {
  group,layout,
  resize(w:number,h:number){width=w;height=h;layout();},
  /** Builds cards in idle time, nearest the view first and one per slice, so a first dive is ready. */
  prewarm(target:THREE.WebGLRenderer){
   renderer=target;
   const step=()=>{
    if(disposed)return;
    if(!cards.length)layout();
    const middle=window.scrollY+height/2,next=cards.filter(card=>!card.building).sort((a,b)=>Math.abs(a.top-middle)-Math.abs(b.top-middle))[0];
    if(!next)return;
    void build(next).then(()=>{idle=schedule(step);});
   };
   idle=schedule(step);
  },
  /** Builds every card the first dive can see now, rather than one per idle slice; resolves once they are complete. */
  nearReady(){
   if(!cards.length)layout();
   const scroll=window.scrollY;
   return Promise.all(cards.filter(card=>withinDiveWindow(card.top,card.height,scroll,height)).map(card=>card.built??build(card))).then(()=>{});
  },
  update(depth:number,dt:number,frozen:boolean,scroll:number){
   amount.value=depth;
   // Reduced motion holds every stack flat at the node, where it reads as the photo, and skips the entry.
   motion.value=frozen?0:1;if(!frozen)time.value+=dt;
   group.visible=depth>.001;
   if(!group.visible){entryClock=0;return;}
   if(entryClock===0){
    // Cards peel open from the centre of the view outward.
    for(const card of cards){const dx=card.left+card.width/2-width/2,dy=card.top+card.height/2-scroll-height/2;card.delay=Math.min(.15,Math.hypot(dx,dy)/height*.1);}
   }
   entryClock+=frozen?10:dt;
   group.updateWorldMatrix(true,false);
   const order:{card:Card;distance:number}[]=[];
   // Every card stays in the scene, so the whole wall is visible from anywhere with no pop-in. Cards near the
   // view are built at once; if idle preloading hasn't reached the rest, one more is built per frame.
   let spare=1;
   for(const card of cards){
    if(!card.building&&(withinDiveWindow(card.top,card.height,scroll,height)||spare-->0))void build(card);
    if(!card.group)continue;
    card.entry.value=entryClock-card.delay;
    const {shiftX,shiftY,curveZ,yaw}=card.place;
    card.group.position.set(card.left+card.width/2-width/2+shiftX*depth,height/2-(card.top+card.height/2+shiftY*depth),(cardDepth+curveZ)*depth);
    card.group.rotation.set(-cardPitch*depth,yaw*Math.PI/180*depth,0);
    card.group.getWorldPosition(camera);order.push({card,distance:camera.z});
   }
   // Cards draw far to near, each as a unit, so their layers stay in order.
   order.sort((a,b)=>a.distance-b.distance).forEach(({card},index)=>{card.group!.renderOrder=index;});
  },
  dispose(){disposed=true;if(typeof cancelIdleCallback==='function')cancelIdleCallback(idle);else clearTimeout(idle);plane.dispose();textures.forEach(texture=>texture.dispose());materials.forEach(mat=>mat.dispose());group.clear();},
 };
}
