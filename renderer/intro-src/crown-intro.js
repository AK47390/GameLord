// Launch intro: light points form a crown, a 3D spin, a flash, then a glowing gold crown
// with silver particles. Same timeline and visuals as design/intro-3d-constellation.html.
// Runs once for 8 seconds and then resolves.
//
// Source for renderer/vendor/crown-intro.js. Rebuild after editing:
//   esbuild renderer/intro-src/crown-intro.js --bundle --format=iife --minify --outfile=renderer/vendor/crown-intro.js
// The renderer loads a classic script because module scripts do not load from file:// in Electron.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// Crown outline in a 240 x 200 box, mapped to world units.
const CROWN = [[30, 160], [30, 90], [70, 125], [120, 40], [170, 125], [210, 90], [210, 160]];
const outline = CROWN.map(([x, y]) => new THREE.Vector2((x - 120) / 20, -(y - 100) / 20));
const DEPTH = 0.9;      // half-depth of the 3D wire crown
const INTRO = 8;        // seconds
const WIRE_R = 0.035;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const prog = (t, a, b) => clamp01((t - a) / (b - a));
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const easeOut = (x) => 1 - Math.pow(1 - x, 3);
const easeOutBack = (x) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };
const bump = (t, a, b) => Math.sin(prog(t, a, b) * Math.PI);

// Point-in-polygon test (ray casting), used to place silver particles inside the crown.
const insideOutline = (x, y) => {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const a = outline[i], b = outline[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

/**
 * Plays the intro inside `container`. `title`, `sub`, `flash`, `bar` and `barFill` are the overlay
 * elements the timeline drives. Resolves after the 8-second intro. Rejects if WebGL cannot start.
 */
function playCrownIntro({ container, title, sub, flash, bar, barFill }) {
  return new Promise((resolve, reject) => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let renderer = null;
    let raf = 0;
    let onResize = null;
    const cleanup = () => {
      cancelAnimationFrame(raf);
      if (onResize) window.removeEventListener('resize', onResize);
      if (renderer) {
        renderer.dispose();
        renderer.domElement.remove();
      }
    };

    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;
      container.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
      camera.position.set(0, 0.4, 11);
      camera.lookAt(0, 0, 0);

      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      scene.add(new THREE.AmbientLight(0xffffff, 0.25));
      const key = new THREE.DirectionalLight(0xfff1d0, 1.4);
      key.position.set(4, 6, 8);
      scene.add(key);

      // Faint background stars that drift in slowly.
      const starCount = 140;
      const starPos = new Float32Array(starCount * 3);
      for (let i = 0; i < starCount; i++) {
        starPos[i * 3] = (Math.random() - 0.5) * 26;
        starPos[i * 3 + 1] = (Math.random() - 0.5) * 16;
        starPos[i * 3 + 2] = (Math.random() - 0.5) * 12 - 4;
      }
      const starGeo = new THREE.BufferGeometry();
      starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
      const starMat = new THREE.PointsMaterial({ color: 0xffe7a6, size: 0.05, transparent: true, opacity: 0, toneMapped: false, depthWrite: false });
      const stars = new THREE.Points(starGeo, starMat);
      scene.add(stars);

      const group = new THREE.Group();   // the wire crown spins and flattens as one object
      scene.add(group);

      // Light points, one per crown vertex on the front.
      const pointMat = new THREE.MeshBasicMaterial({ color: 0xfff3c9, transparent: true, opacity: 1, toneMapped: false });
      const points = outline.map((v, i) => {
        const m = new THREE.Mesh(new THREE.SphereGeometry(i === 1 || i === 3 || i === 5 ? 0.13 : 0.09, 20, 14), pointMat.clone());
        m.position.set(v.x, v.y, DEPTH);
        m.scale.setScalar(0.001);
        group.add(m);
        return m;
      });

      // Straight edges: a unit-height cylinder whose base sits at the start point, so it can grow.
      const edgeGeo = new THREE.CylinderGeometry(WIRE_R, WIRE_R, 1, 8, 1, false);
      edgeGeo.translate(0, 0.5, 0);
      const wireMat = new THREE.MeshBasicMaterial({ color: 0xffeeb8, transparent: true, opacity: 1, toneMapped: false });
      const backMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0, toneMapped: false });
      const up = new THREE.Vector3(0, 1, 0);

      const makeEdge = (a, b, material) => {
        const dir = new THREE.Vector3().subVectors(b, a);
        const len = dir.length();
        const m = new THREE.Mesh(edgeGeo, material);
        m.position.copy(a);
        m.quaternion.setFromUnitVectors(up, dir.normalize());
        m.scale.set(1, 0.0001, 1);
        m.userData.len = len;
        group.add(m);
        return m;
      };

      const frontEdges = outline.map((v, i) => {
        const w = outline[(i + 1) % outline.length];
        return makeEdge(new THREE.Vector3(v.x, v.y, DEPTH), new THREE.Vector3(w.x, w.y, DEPTH), wireMat);
      });
      const backEdges = outline.map((v, i) => {
        const w = outline[(i + 1) % outline.length];
        return makeEdge(new THREE.Vector3(v.x, v.y, -DEPTH), new THREE.Vector3(w.x, w.y, -DEPTH), backMat);
      });
      const struts = outline.map((v) => makeEdge(new THREE.Vector3(v.x, v.y, -DEPTH), new THREE.Vector3(v.x, v.y, DEPTH), backMat));

      // The flat 2D crown that remains after the flash. Glowing gold.
      const flatMat = new THREE.MeshStandardMaterial({
        color: 0xd9a441, metalness: 1, roughness: 0.22,
        emissive: 0xc8912e, emissiveIntensity: 0, transparent: true, opacity: 0
      });
      const flat = new THREE.Mesh(new THREE.ShapeGeometry(new THREE.Shape(outline), 4), flatMat);
      flat.visible = false;
      scene.add(flat);

      // Silver particles that drift inside the crown.
      const particleCount = 120;
      const bases = [];
      while (bases.length < particleCount) {
        const x = (Math.random() - 0.5) * 9;
        const y = (Math.random() - 0.5) * 6.4;
        if (insideOutline(x, y)) bases.push({ x, y, ph: Math.random() * Math.PI * 2, sp: 0.6 + Math.random() * 0.8 });
      }
      const particlePos = new Float32Array(particleCount * 3);
      const particleGeo = new THREE.BufferGeometry();
      particleGeo.setAttribute('position', new THREE.BufferAttribute(particlePos, 3));
      const silverMat = new THREE.PointsMaterial({ color: 0xdfe6ef, size: 0.07, transparent: true, opacity: 0, toneMapped: false, depthWrite: false });
      scene.add(new THREE.Points(particleGeo, silverMat));

      // Bloom makes points, lines and the gold glow.
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(scene, camera));
      const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.5, 0.2);
      composer.addPass(bloom);
      composer.addPass(new OutputPass());

      const resize = () => {
        const w = container.clientWidth || window.innerWidth;
        const h = container.clientHeight || window.innerHeight;
        renderer.setSize(w, h, false);
        composer.setSize(w, h);
        bloom.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      };
      onResize = resize;
      window.addEventListener('resize', resize);
      resize();

      // Timeline, seconds (total 8 s):
      //  0.0-1.1  light points appear one by one
      //  1.3-2.9  straight lines join the points into the crown, one edge at a time
      //  3.0-3.6  depth (back loop and struts) appears
      //  3.4-5.0  the 3D crown spins a full turn
      //  5.0-5.5  the crown flattens to 2D, flash
      //  5.4-5.9  glowing gold crown fills in; points and lines are gone by 5.9
      //  5.8-6.4  silver particles appear inside the crown
      //  6.4      title, 6.9 subtitle
      //  7.4-7.9  fade out
      const frame = (t) => {
        const fadeOut = 1 - prog(t, 7.4, 7.9);
        const gone = 1 - prog(t, 5.5, 5.9);

        stars.rotation.z = 0.03 * t;
        starMat.opacity = 0.7 * prog(t, 0, 1.2) * fadeOut;

        points.forEach((p, i) => {
          p.scale.setScalar(Math.max(0.001, easeOutBack(prog(t, i * 0.14, i * 0.14 + 0.5))));
          p.material.opacity = gone * fadeOut;
          p.visible = t < 5.9;
        });

        const edgeSpan = 0.23;
        frontEdges.forEach((m, i) => {
          const p = easeInOut(prog(t, 1.3 + i * edgeSpan, 1.3 + (i + 1) * edgeSpan));
          m.scale.y = Math.max(0.0001, m.userData.len * p);
        });
        const depthGrow = easeInOut(prog(t, 3.0, 3.6));
        backEdges.concat(struts).forEach((m) => {
          m.scale.y = Math.max(0.0001, m.userData.len * depthGrow);
        });
        wireMat.opacity = gone * fadeOut;
        backMat.opacity = gone * fadeOut * prog(t, 3.0, 3.6);

        // Spin one full turn, then face-on again.
        group.rotation.y = 2 * Math.PI * easeInOut(prog(t, 3.4, 5.0));
        group.rotation.x = 0.12 * bump(t, 3.2, 5.2);

        // Flatten the depth to a 2D crown.
        group.scale.z = Math.max(0.001, 1 - easeInOut(prog(t, 5.0, 5.5)));
        group.visible = t < 5.9;

        bloom.strength = 0.5 + 1.6 * bump(t, 4.9, 5.5);
        flash.style.opacity = String(0.85 * bump(t, 4.95, 5.5));

        // Gold crown: fades in after the flash and glows with a slow pulse.
        flat.visible = t >= 5.0;
        flatMat.opacity = prog(t, 5.4, 5.9) * fadeOut;
        flatMat.emissiveIntensity = (0.5 + 0.2 * Math.sin(t * 2.2)) * prog(t, 5.4, 6.0);

        // Silver particles drift inside the crown.
        silverMat.opacity = 0.95 * prog(t, 5.8, 6.4) * fadeOut;
        for (let i = 0; i < particleCount; i++) {
          const b = bases[i];
          particlePos[i * 3] = b.x + Math.sin(t * b.sp + b.ph) * 0.2;
          particlePos[i * 3 + 1] = b.y + Math.cos(t * b.sp * 0.8 + b.ph * 1.3) * 0.2;
          particlePos[i * 3 + 2] = 0.08;
        }
        particleGeo.attributes.position.needsUpdate = true;

        title.style.opacity = String(prog(t, 6.4, 7.0) * fadeOut);
        sub.style.opacity = String(prog(t, 6.9, 7.5) * fadeOut);
        // Progress bar under the title: appears with it, fills until the intro ends at 8 s.
        bar.style.opacity = String(prog(t, 6.4, 7.0) * fadeOut);
        barFill.style.transform = `scaleX(${prog(t, 6.4, INTRO)})`;
        container.style.opacity = String(prog(t, 0, 0.4) * fadeOut);
      };

      if (reduceMotion) {
        // Show the finished crown and title, without motion, for the same 8 seconds.
        frame(7.0);
        composer.render();
        setTimeout(() => { cleanup(); resolve(); }, INTRO * 1000);
        return;
      }

      const start = performance.now();
      const tick = (now) => {
        const t = (now - start) / 1000;
        if (t >= INTRO) {
          frame(INTRO);
          cleanup();
          resolve();
          return;
        }
        frame(t);
        composer.render();
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

window.CrownIntro = { play: playCrownIntro };
