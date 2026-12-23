// The step written by hand in JavaScript, independently of the policy. This is the reference.
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v), floorOf = (l) => 304 - l * 54;
export function step(s, i) {
  const h = i.h, low = floorOf(s.lostYou), far = floorOf(s.lostRival), you = clamp(s.you + i.move * 230 * h, 56, low - 26);
  const look = s.rival.look - h, due = look <= 0, want = due ? (s.ball.vx > 0 ? s.ball.y + s.ball.vy * 0.12 + (i.roll - 0.5) * 44 : 160) : s.rival.want;
  const rivalY = clamp(s.rival.y + clamp(want - s.rival.y, -150 * h, 150 * h), 56, far - 26);
  const nx = s.ball.x + s.ball.vx * h, ny = s.ball.y + s.ball.vy * h, ground = nx < 256 ? low : far;
  const vy = ny < 44 ? Math.abs(s.ball.vy) : ny > ground ? -Math.abs(s.ball.vy) : s.ball.vy;
  const b = { x: nx, y: clamp(ny, 44, ground), vx: s.ball.vx, vy, hit: "none" };
  for (const p of [{ id: "you", x: 30, y: you, face: 1 }, { id: "rival", x: 482, y: rivalY, face: -1 }]) {
    if (b.hit === "none" && b.x > p.x - 9 && b.x < p.x + 9 && b.y > p.y - 32 && b.y < p.y + 32 && b.vx * p.face < 0) { b.vy += (b.y - p.y) * 3; b.x = p.x + p.face * 9; b.vx = -b.vx * 1.04; b.hit = p.id; }
  }
  const mine = b.x > 512, theirs = b.x < 0, sp = 240 + (s.lostYou + s.lostRival + 1) * 26, lostYou = s.lostYou + +theirs, lostRival = s.lostRival + +mine;
  return { you, rival: { y: rivalY, want, look: due ? 0.22 : look }, ball: mine || theirs ? { x: 256, y: 150, vx: mine ? sp : -sp, vy: (i.roll - 0.5) * 220 } : { x: b.x, y: b.y, vx: b.vx, vy: b.vy }, lostYou, lostRival, event: mine ? "goal" : theirs ? "conceded" : b.hit, over: lostYou >= 4 || lostRival >= 4 };
}

export const start = () => ({ you: 160, rival: { y: 160, want: 160, look: 0 }, ball: { x: 256, y: 150, vx: -240, vy: 80 }, lostYou: 0, lostRival: 0, event: 'none', over: false });
