// Moving between sheets on the stage. A step to the next or previous page is a quick page flip (dir > 0: the current
// page turns away; dir < 0: the previous page turns back over it). Any other move (dir === 0: the outline, a tab, a
// link) is a short fade, since flipping one page across ten chapters would say something false.
// Reduced motion, and a window nobody is looking at, get no animation.
// Turns never queue: starting one finishes the running one at once, so a burst of arrow presses stays instant.
const FLIP_MS = 380;
const FADE_MS = 160;
const FLIP_EASE = 'cubic-bezier(.4, 0, .5, 1)';
const FADE_EASE = 'cubic-bezier(.3, .8, .3, 1)';
// The sheet stops short of edge-on and fades, so it stays inside the stage instead of swinging over the outline.
const TURNED = 'rotateY(-84deg)';

let running = null; // the turn in progress: { finish() }

/** Jump the running turn (if any) to its end state. */
export function finishTurn() { running?.finish(); }

function flip(oldSheet, newSheet, dir) {
  const sheet = dir > 0 ? oldSheet : newSheet;
  const away = [{ transform: 'rotateY(0deg)', opacity: 1 }, { opacity: 1, offset: 0.6 }, { transform: TURNED, opacity: 0 }];
  const shade = [{ opacity: 0 }, { opacity: 0.85 }];
  const frames = dir > 0 ? away : [...away].reverse().map((f) => ({ ...f, offset: f.offset == null ? undefined : 1 - f.offset }));
  const opts = { duration: FLIP_MS, easing: FLIP_EASE, fill: 'both' };
  sheet.classList.add('top', 'turning');
  const anims = [sheet.animate(frames, opts)];
  const shadeEl = sheet.querySelector('.shade');
  if (shadeEl) anims.push(shadeEl.animate(dir > 0 ? shade : [...shade].reverse(), opts));
  return { anims, cleanup: () => sheet.classList.remove('top', 'turning') };
}

/** The new sheet fades in over the old one and settles into place. */
function fade(newSheet) {
  const frames = [{ transform: 'translateY(6px)', opacity: 0 }, { transform: 'none', opacity: 1 }];
  newSheet.classList.add('top');
  return { anims: [newSheet.animate(frames, { duration: FADE_MS, easing: FADE_EASE, fill: 'both' })], cleanup: () => newSheet.classList.remove('top') };
}

/**
 * Put newSheet on the stage and take oldSheet off it. Returns a promise that resolves when the turn has ended
 * (or was cut short by the next one). The new sheet is attached before this returns, so callers need not wait.
 */
export function turn(stage, oldSheet, newSheet, dir = 0) {
  running?.finish();
  stage.append(newSheet);
  if (oldSheet === newSheet) return Promise.resolve();
  const still = document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!oldSheet || still || typeof newSheet.animate !== 'function') {
    oldSheet?.remove();
    return Promise.resolve();
  }
  const { anims, cleanup } = dir ? flip(oldSheet, newSheet, dir) : fade(newSheet);
  return new Promise((resolve) => {
    const me = {
      finish() {
        if (running !== me) return;
        running = null;
        for (const a of anims) a.cancel();
        cleanup();
        oldSheet.remove();
        resolve();
      },
    };
    running = me;
    // A cancelled animation rejects `finished`; either way the turn is over.
    Promise.all(anims.map((a) => a.finished)).then(me.finish, me.finish);
  });
}

/** Horizontal swipe (touch / pen) on an element → callback(+1 | -1). */
export function onSwipe(el, cb) {
  let start = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    start = { x: e.clientX, y: e.clientY, t: Date.now() };
  });
  el.addEventListener('pointerup', (e) => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 1.6 && Date.now() - start.t < 800) cb(dx < 0 ? 1 : -1);
    start = null;
  });
}
