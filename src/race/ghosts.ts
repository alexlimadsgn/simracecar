import * as THREE from 'three';
import { CarView, buildCar } from '../game/carModel';
import { CarConfig, carTune } from '../game/config';
import type { Car } from '../game/car';
import type { PlayerInfo, PoseMsg } from '../net/protocol';

// desenha um pouco no passado, no relógio de quem enviou: sempre há duas poses para interpolar
const DELAY = 160, MAX_EXTRAPOLATE = 250, BUFFER = 24;
// meia caixa do carro no chão (largura, comprimento) e quanto a batida devolve
const HALF_W = .9, HALF_L = 2.1, BOUNCE = .35;

interface Snap { t: number; p: THREE.Vector3; q: THREE.Quaternion; l: THREE.Vector3 }
export interface Ghost {
  id: number; view: CarView; buf: Snap[]; offset: number | null; s: number; v: number; spin: number;
  /** pose e velocidade do quadro atual, usadas também na colisão */
  p: THREE.Vector3; q: THREE.Quaternion; l: THREE.Vector3; live: boolean;
}

const fa = new THREE.Vector3(), fb = new THREE.Vector3(), d = new THREE.Vector3(), n = new THREE.Vector3(), q = new THREE.Quaternion(), mid = new THREE.Vector3();

/** Projeção da caixa de um carro num eixo do plano do chão. */
const reach = (fx: number, fz: number, ax: number, az: number) => Math.abs(fx * ax + fz * az) * HALF_L + Math.abs(fz * ax - fx * az) * HALF_W;

/** Carros dos outros jogadores. Cada navegador calcula a física só do próprio carro,
 *  e cada um reage sozinho à batida: assim os dois lados sentem o choque. */
export class Ghosts {
  list = new Map<number, Ghost>();

  constructor(private scene: THREE.Scene, private material: THREE.Material) {}

  sync(players: PlayerInfo[], you: number) {
    for (const p of players) {
      if (p.id === you || this.list.has(p.id)) continue;
      const config = p.car as unknown as CarConfig, view = buildCar(this.material, config), tune = carTune(config);
      view.root.visible = false;
      view.wheels.forEach((g, i) => g.position.set(i % 2 ? -.82 : .82, -tune.rest, i < 2 ? 1.32 : -1.32));
      this.scene.add(view.root);
      this.list.set(p.id, { id: p.id, view, buf: [], offset: null, s: -1e9, v: 0, spin: 0, p: new THREE.Vector3(), q: new THREE.Quaternion(), l: new THREE.Vector3(), live: false });
    }
    for (const [id, g] of this.list) if (!players.some(p => p.id === id)) {
      this.scene.remove(g.view.root);
      this.list.delete(id);
    }
  }

  /** Nova corrida: a pose da pista anterior não vale mais. */
  clear() {
    for (const g of this.list.values()) { g.buf.length = 0; g.offset = null; g.s = -1e9; g.v = 0; g.live = false; g.view.root.visible = false; }
  }

  receive(m: PoseMsg, now: number) {
    const g = this.list.get(m.id ?? 0);
    if (!g || !m.l) return;
    const last = g.buf[g.buf.length - 1];
    if (last && m.k <= last.t) return; // fora de ordem
    // diferença entre os relógios: segue o menor atraso visto e corrige a deriva devagar
    const sample = now - m.k;
    g.offset = g.offset === null || sample < g.offset ? sample : g.offset + (sample - g.offset) * .02;
    const snap = g.buf.length >= BUFFER ? g.buf.shift()! : { t: 0, p: new THREE.Vector3(), q: new THREE.Quaternion(), l: new THREE.Vector3() };
    snap.t = m.k; snap.p.fromArray(m.p); snap.q.fromArray(m.q); snap.l.fromArray(m.l);
    g.buf.push(snap);
    g.s = m.s; g.v = m.v;
    g.view.brake.color.setHex(m.b ? 0xff2020 : 0x7a0a10);
  }

  update(now: number, dt: number) {
    for (const g of this.list.values()) {
      const buf = g.buf;
      if (!buf.length || g.offset === null) continue;
      const t = now - g.offset - DELAY, last = buf[buf.length - 1];
      if (t >= last.t) {
        // sem pose nova ainda: segue em frente pela velocidade, por pouco tempo
        g.p.copy(last.p).addScaledVector(last.l, Math.min(t - last.t, MAX_EXTRAPOLATE) / 1000);
        g.q.copy(last.q); g.l.copy(last.l);
      } else if (t <= buf[0].t) {
        g.p.copy(buf[0].p); g.q.copy(buf[0].q); g.l.copy(buf[0].l);
      } else {
        let k = buf.length - 2;
        while (k > 0 && buf[k].t > t) k--;
        const a = buf[k], b = buf[k + 1], u = (t - a.t) / Math.max(1, b.t - a.t);
        g.p.lerpVectors(a.p, b.p, u); g.q.slerpQuaternions(a.q, b.q, u); g.l.lerpVectors(a.l, b.l, u);
      }
      g.live = true;
      g.view.root.visible = true;
      g.view.root.position.copy(g.p);
      g.view.root.quaternion.copy(g.q);
      g.spin += g.v * dt / .33;
      for (const w of g.view.wheels) w.children[0].rotation.x = g.spin;
    }
  }

  /** Empurra o próprio carro para fora de quem ele tocou. Os dois têm a mesma massa,
   *  então cada lado aplica metade da troca de velocidade; o outro jogador faz a sua metade. */
  collide(car: Car) {
    const b = car.body, t = b.translation(), r = b.rotation(), lv = b.linvel();
    q.set(r.x, r.y, r.z, r.w);
    fa.set(0, 0, 1).applyQuaternion(q); fa.y = 0; fa.normalize();
    for (const g of this.list.values()) {
      if (!g.live || Math.abs(g.p.y - t.y) > 1.6) continue;
      d.set(t.x - g.p.x, 0, t.z - g.p.z);
      if (d.lengthSq() > 25) continue;
      fb.set(0, 0, 1).applyQuaternion(g.q); fb.y = 0; fb.normalize();
      // separação pelos quatro eixos das duas caixas: o de menor sobreposição dá a normal
      let depth = Infinity;
      for (const [ax, az] of [[fa.x, fa.z], [fa.z, -fa.x], [fb.x, fb.z], [fb.z, -fb.x]]) {
        const dist = d.x * ax + d.z * az, over = reach(fa.x, fa.z, ax, az) + reach(fb.x, fb.z, ax, az) - Math.abs(dist);
        if (over <= 0) { depth = 0; break; }
        if (over < depth) { depth = over; n.set(ax * Math.sign(dist || 1), 0, az * Math.sign(dist || 1)); }
      }
      if (!depth) continue;
      const vn = (lv.x - g.l.x) * n.x + (lv.z - g.l.z) * n.z;
      // aproximando: devolve parte do choque; encostado: só separa, sem tremer
      const want = Math.max(vn < 0 ? -vn * BOUNCE : 0, Math.min(3, depth * 4));
      const dv = Math.max(0, want - vn) / 2;
      if (dv < .01) continue;
      // aplicado entre os dois carros: batida fora do centro também faz girar
      mid.set((t.x + g.p.x) / 2, t.y, (t.z + g.p.z) / 2);
      const j = b.mass() * dv;
      b.applyImpulseAtPoint({ x: n.x * j, y: 0, z: n.z * j }, mid, true);
    }
  }
}
