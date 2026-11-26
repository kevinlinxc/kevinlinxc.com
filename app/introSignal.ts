// Coordinates the once-per-load intro dive between the scene (TideField) and the dive controller.
let played=false,resolveScene=()=>{};
/** Resolves once the depth scene the intro shows is built and compiled. */
export const sceneReady=new Promise<void>(resolve=>{resolveScene=resolve;});
export const markSceneReady=()=>resolveScene();
/** The intro plays once per page load, not again after client-side navigation back home. */
export const introPending=()=>!played&&!matchMedia('(prefers-reduced-motion: reduce)').matches&&!location.hash&&window.scrollY<=40;
export const markIntroPlayed=()=>{played=true;};
