// On-screen touch controls for the Box3D cartridge pages — a virtual stick
// (movement) and a jump button, shown only on coarse-pointer devices; desktop
// gets no DOM and bits() === 0.
//
// Produces the same 5-bit input mask as the pages' keyboard helper:
// bit0=jump(+Y) bit1=-Z(up) bit2=-X(left) bit3=+X(right) bit4=+Z(down),
// so callers just OR it in: `keyBits() | touch.bits()`.

const RADIUS = 52;      // px the knob can travel from the base center
const THRESHOLD = 18;   // px of deflection per axis before a direction engages

/** Install the controls. Returns { active, bits }. */
export function createTouchControls() {
  const coarse = matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
  if (!coarse) return { active: false, bits: () => 0 };

  const style = document.createElement("style");
  style.textContent = `
    .tc-base, .tc-jump {
      position: fixed; z-index: 50; touch-action: none; user-select: none;
      -webkit-user-select: none; -webkit-tap-highlight-color: transparent;
      background: rgba(23,29,36,.55); border: 1px solid #26303a; border-radius: 50%;
    }
    .tc-base { left: 18px; bottom: 18px; width: ${RADIUS * 2 + 36}px; height: ${RADIUS * 2 + 36}px; }
    .tc-knob {
      position: absolute; left: 50%; top: 50%; width: 56px; height: 56px;
      margin: -28px 0 0 -28px; border-radius: 50%;
      background: rgba(142,199,255,.28); border: 1px solid #8ec7ff;
      transition: transform .06s linear;
    }
    .tc-base.tc-live .tc-knob { transition: none; background: rgba(142,199,255,.45); }
    .tc-jump {
      right: 22px; bottom: 34px; width: 84px; height: 84px;
      display: flex; align-items: center; justify-content: center;
      color: #cdd6e0; font: 13px ui-monospace, Menlo, monospace;
    }
    .tc-jump.tc-live { background: rgba(142,199,255,.35); border-color: #8ec7ff; color: #fff; }
  `;
  document.head.appendChild(style);

  const base = document.createElement("div");
  base.className = "tc-base";
  const knob = document.createElement("div");
  knob.className = "tc-knob";
  base.appendChild(knob);
  const jump = document.createElement("div");
  jump.className = "tc-jump";
  jump.textContent = "jump";
  document.body.append(base, jump);

  let stickBits = 0, jumpHeld = false, stickPointer = null;

  // capture keeps the drag alive when the finger wanders off the element;
  // losing it (e.g. a stale pointer id) must not kill the press itself
  const capture = (el, id) => { try { el.setPointerCapture(id); } catch {} };

  function setKnob(dx, dy) {
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    stickBits = ((dy < -THRESHOLD) ? 0x02 : 0) | ((dx < -THRESHOLD) ? 0x04 : 0)
      | ((dx > THRESHOLD) ? 0x08 : 0) | ((dy > THRESHOLD) ? 0x10 : 0);
  }

  function stickMove(e) {
    const r = base.getBoundingClientRect();
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > RADIUS) { dx *= RADIUS / len; dy *= RADIUS / len; }
    setKnob(dx, dy);
  }

  base.addEventListener("pointerdown", e => {
    e.preventDefault();
    stickPointer = e.pointerId;
    capture(base, e.pointerId);
    base.classList.add("tc-live");
    stickMove(e);
  });
  base.addEventListener("pointermove", e => { if (e.pointerId === stickPointer) stickMove(e); });
  const stickEnd = e => {
    if (e.pointerId !== stickPointer) return;
    stickPointer = null;
    base.classList.remove("tc-live");
    setKnob(0, 0);
  };
  base.addEventListener("pointerup", stickEnd);
  base.addEventListener("pointercancel", stickEnd);

  jump.addEventListener("pointerdown", e => {
    e.preventDefault();
    capture(jump, e.pointerId);
    jump.classList.add("tc-live");
    jumpHeld = true;
  });
  const jumpEnd = () => { jump.classList.remove("tc-live"); jumpHeld = false; };
  jump.addEventListener("pointerup", jumpEnd);
  jump.addEventListener("pointercancel", jumpEnd);

  return { active: true, bits: () => stickBits | (jumpHeld ? 0x01 : 0) };
}
