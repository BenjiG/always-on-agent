// Centre de tri : anime l'état des tickets dans le décor exporté depuis Blender.
//
//   const scene = await createTriageScene(conteneur);
//   scene.update(model);   // à chaque changement d'état
//   scene.dispose();
//
// `model` ne contient que ce que la scène montre ; c'est l'appelant qui interprète les données :
//   tickets : [{ id, kind: 'incident' | 'other', severity, triaged, labels, deploys: [clé] }]
//             dans l'ordre de la file (le plus ancien en tête)
//   deploys : [{ key, service, version, deployedAt }] dans l'ordre d'affichage
//   otherLabel : texte de l'étiquette des tickets hors incident (dépend de la langue)
//
// `onEvent({ type, ticket })` signale les moments de l'animation, pour les sons par exemple :
// scan, label, divert, link, et busy / settled quand la scène se met en mouvement ou au repos.
//
// Le décor (assets/triage-center.glb, généré par demo/blender/build_scene.py) fournit les pièces
// et les repères `TC_anchor_*` ; tout ce qui dépend des données (cubes, étiquettes, blocs deploy,
// fils) et tous les effets lumineux sont créés ici.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const SEVERITY_COLORS = { P0: '#ff2a3c', P1: '#ff8a1c', P2: '#ffd21f', P3: '#2e8bff' };
const OTHER_COLOR = '#9d6bff';            // hors incident (voie latérale)
const UNKNOWN_SEVERITY_COLOR = '#6f8fb8';
const colorFor = (ticket) =>
  (ticket.kind === 'incident' ? SEVERITY_COLORS[ticket.severity] ?? UNKNOWN_SEVERITY_COLOR : OTHER_COLOR);

const BACKGROUND = 0x04060b;
const CYAN = 0x38c8ff;          // couleur du portique au repos
const AMBER = 0xff9a2a;         // couleur de la voie latérale
const SLOT_SPACING = 0.95;      // écart entre deux cubes à l'arrêt
// Vitesses de croisière (unités/s). Le cube passe de l'une à l'autre en douceur.
const SPEED = { approach: 3.2, scan: 1.15, exit: 3.0, cruise: 4.4 };
const THREAD_GROW_SECONDS = 0.8;
const LABEL_SLAP_SECONDS = 0.34;
const DROP_HEIGHT = 2.4;        // hauteur d'où un nouveau cube tombe sur le tapis
const MAX_SPARKS = 420;
const FONT = '"SF Mono", "JetBrains Mono", Menlo, Consolas, monospace';

const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
const easeOutBack = (t) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2;
const rand = (min, max) => min + Math.random() * (max - min);

// Ressort amorti : `state.x` rejoint `target` avec un léger dépassement, ce qui donne du rebond.
function spring(state, target, stiffness, damping, dt) {
  state.v += ((target - state.x) * stiffness - state.v * damping) * dt;
  state.x += state.v * dt;
}

const PLAIN_VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';

export async function createTriageScene(container, { assetUrl = 'assets/triage-center.glb', onEvent = () => {} } = {}) {
  const emit = (type, ticket) => onEvent({ type, ticket: ticket && { id: ticket.vm.id, kind: ticket.vm.kind, severity: ticket.vm.severity } });

  // ---------------------------------------------------------------- rendu
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = THREE.NeutralToneMapping;   // garde les couleurs de sévérité saturées
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  scene.fog = new THREE.Fog(BACKGROUND, 22, 48);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.25;
  pmrem.dispose();
  scene.add(new THREE.HemisphereLight(0x9fc4ff, 0x05070c, 0.3));
  const key = new THREE.DirectionalLight(0xdfeaff, 0.9);
  key.position.set(-4, 9, 7);
  scene.add(key);

  const camera = new THREE.PerspectiveCamera(34, 1, 1, 120);
  const composer = new EffectComposer(
    renderer,
    new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }),
  );
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.55, 0.65, 0.55));
  composer.addPass(new OutputPass());

  // ---------------------------------------------------------------- décor Blender
  const gltf = await new GLTFLoader().loadAsync(assetUrl);
  scene.add(gltf.scene);
  gltf.scene.updateMatrixWorld(true);
  const part = (name) => {
    const node = gltf.scene.getObjectByName(`TC_${name}`);
    if (!node) throw new Error(`Pièce « TC_${name} » absente de ${assetUrl} : réexporter la scène Blender.`);
    return node;
  };
  const anchor = Object.fromEntries(
    ['spawn', 'queue_tail', 'queue_head', 'scan', 'label', 'divert', 'main_a', 'main_b', 'side_a', 'side_b', 'deploy_a', 'deploy_b']
      .map((name) => [name, part(`anchor_${name}`).getWorldPosition(new THREE.Vector3())]),
  );

  const takePrototype = (name) => {
    const mesh = part(name);
    mesh.removeFromParent();
    mesh.geometry.computeBoundingBox();
    return { geometry: mesh.geometry, material: mesh.material, size: mesh.geometry.boundingBox.getSize(new THREE.Vector3()) };
  };
  const ticketProto = takePrototype('proto_ticket');
  const deployProto = takePrototype('proto_deploy');
  const cubeHalf = ticketProto.size.y / 2;
  const beltY = anchor.scan.y;
  const onBelt = (p) => new THREE.Vector3(p.x, p.y + cubeHalf, p.z);
  const scanX = anchor.scan.x;
  const softDot = makeSoftDotTexture();

  // Tapis : lattes et chevrons lumineux dessinés par shader. Au repos, une onde de lumière
  // parcourt les chevrons dans le sens de la marche ; quand des cubes circulent, le tapis défile.
  const belts = [['belt_main_surface', CYAN], ['belt_side_surface', AMBER]].map(([name, color]) => {
    const mesh = part(name);
    mesh.geometry.computeBoundingBox();
    const uniforms = {
      uLength: { value: mesh.geometry.boundingBox.getSize(new THREE.Vector3()).x },
      uOffset: { value: 0 },
      uTime: { value: 0 },
      uGlow: { value: 0 },
      uColor: { value: new THREE.Color(color) },
    };
    mesh.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: PLAIN_VERTEX,
      fragmentShader: `
        uniform float uLength; uniform float uOffset; uniform float uTime; uniform float uGlow; uniform vec3 uColor;
        varying vec2 vUv;
        void main() {
          float x = vUv.x * uLength - uOffset;
          float across = abs(vUv.y - 0.5);
          float seam = 1.0 - smoothstep(0.0, 0.03, abs(fract(x / 0.42) - 0.5));
          float band = fract((x + across * 1.1) / 1.5);
          float chevron = smoothstep(0.0, 0.02, band) * smoothstep(0.12, 0.08, band) * smoothstep(0.38, 0.32, across);
          float wave = 0.5 + 0.5 * sin(vUv.x * uLength * 0.9 - uTime * 2.4);
          float edge = smoothstep(0.455, 0.47, across) * smoothstep(0.5, 0.485, across);
          vec3 color = vec3(0.016, 0.020, 0.028) * (1.0 - 0.55 * seam);
          color += uColor * chevron * (0.05 + 0.16 * wave * wave + 0.45 * uGlow);
          color += uColor * edge * (0.12 + 0.35 * uGlow);
          gl_FragColor = vec4(color, 1.0);
        }`,
    });
    return uniforms;
  });
  let beltDrive = 0;

  // Sol : grille discrète qui se perd dans le noir, éclairée par le tapis et par le portique.
  const floorUniforms = { uBackground: { value: new THREE.Color(BACKGROUND) }, uAccent: { value: new THREE.Color(CYAN) }, uBoost: { value: 0 }, uScanX: { value: scanX } };
  part('floor').material = new THREE.ShaderMaterial({
    uniforms: floorUniforms,
    vertexShader: 'varying vec3 vWorld; void main() { vWorld = (modelMatrix * vec4(position, 1.0)).xyz; gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0); }',
    fragmentShader: `
      uniform vec3 uBackground; uniform vec3 uAccent; uniform float uBoost; uniform float uScanX;
      varying vec3 vWorld;
      void main() {
        vec2 p = vWorld.xz;
        vec2 cell = abs(fract(p - 0.5) - 0.5) / fwidth(p);
        float line = 1.0 - min(min(cell.x, cell.y), 1.0);
        float fade = smoothstep(19.0, 3.0, length(p - vec2(0.4, 0.0)));
        vec3 color = mix(uBackground, vec3(0.010, 0.014, 0.022), fade);
        color += vec3(0.03, 0.11, 0.19) * line * fade * fade * 0.2;
        color += vec3(0.0, 0.012, 0.022) * exp(-p.y * p.y / 7.0) * smoothstep(12.0, 6.0, abs(p.x));
        vec2 q = p - vec2(uScanX, 0.0);
        color += uAccent * exp(-dot(q, q) / 4.5) * (0.035 + 0.16 * uBoost);
        gl_FragColor = vec4(color, 1.0);
      }`,
  });

  // Portique : faisceau, néons et lumière prennent la couleur du verdict au passage d'un cube.
  const beamUniforms = { uTime: { value: 0 }, uBoost: { value: 0 }, uColor: { value: new THREE.Color(CYAN) } };
  part('gantry_beam').material = new THREE.ShaderMaterial({
    uniforms: beamUniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: PLAIN_VERTEX,
    fragmentShader: `
      uniform float uTime; uniform float uBoost; uniform vec3 uColor; varying vec2 vUv;
      void main() {
        float lines = 0.5 + 0.5 * sin(vUv.y * 80.0 - uTime * 6.0);
        float sweep = smoothstep(0.14, 0.0, abs(vUv.y - fract(uTime * (0.4 + 1.1 * uBoost))));
        float edges = smoothstep(0.0, 0.06, vUv.x) * smoothstep(1.0, 0.94, vUv.x);
        float alpha = (0.09 + 0.09 * lines + 0.4 * sweep) * edges * (1.0 + 2.4 * uBoost);
        gl_FragColor = vec4(mix(uColor, vec3(1.0), 0.25) * (1.0 + uBoost), alpha);
      }`,
  });
  const gantryGlow = part('gantry_top_glow').material.clone();
  for (const name of ['gantry_top_glow', 'gantry_post_back_glow', 'gantry_post_front_glow']) part(name).material = gantryGlow;
  const gantryIdle = gantryGlow.emissiveIntensity;
  const scanUniform = { value: scanX };
  const scanLight = new THREE.PointLight(CYAN, 0, 7, 1.6);
  scanLight.position.set(scanX, beltY + 1.4, 0);
  scene.add(scanLight);
  const idleColor = gantryGlow.emissive.clone();              // la couleur donnée au néon dans Blender
  const accent = idleColor.clone();                           // couleur courante du portique
  const verdict = { color: idleColor.clone(), until: 0 };

  // Aiguillage : le bras pivote, avec un léger rebond, pour s'aligner sur la voie latérale.
  const arm = part('diverter_arm');
  const sideDir = anchor.side_b.clone().sub(anchor.divert).setY(0).normalize();
  const sideYaw = Math.atan2(-sideDir.z, sideDir.x);
  const armAngle = { x: 0, v: 0 };
  let armOpen = false;

  // ---------------------------------------------------------------- effets
  // Étincelles : un seul nuage de points réutilisé. Une étincelle s'éteint en virant au noir,
  // ce qui la rend invisible en fusion additive.
  const sparks = {
    cursor: 0,
    life: new Float32Array(MAX_SPARKS),
    span: new Float32Array(MAX_SPARKS),
    velocity: new Float32Array(MAX_SPARKS * 3),
    tint: new Float32Array(MAX_SPARKS * 3),
    geometry: new THREE.BufferGeometry(),
  };
  sparks.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_SPARKS * 3), 3));
  sparks.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_SPARKS * 3), 3));
  const sparkPoints = new THREE.Points(sparks.geometry, new THREE.PointsMaterial({
    size: 0.6, map: softDot, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  }));
  sparkPoints.frustumCulled = false;
  scene.add(sparkPoints);

  function spark(origin, color, speed, lift, seconds) {
    const i = sparks.cursor;
    sparks.cursor = (i + 1) % MAX_SPARKS;
    sparks.geometry.attributes.position.setXYZ(i, origin.x, origin.y, origin.z);
    const angle = rand(0, Math.PI * 2);
    const out = rand(0.3, 1) * speed;
    sparks.velocity.set([Math.cos(angle) * out, rand(0.2, 1) * lift, Math.sin(angle) * out], i * 3);
    // Teinte tirée vers le blanc : une étincelle bleue ou rouge pure se voit mal sur fond sombre.
    sparks.tint.set([color.r * 0.65 + 0.35, color.g * 0.65 + 0.35, color.b * 0.65 + 0.35], i * 3);
    sparks.life[i] = sparks.span[i] = seconds * rand(0.6, 1);
  }

  function burst(origin, color, count, { speed = 2.4, lift = 2.6, seconds = 1.0 } = {}) {
    for (let i = 0; i < count; i++) spark(origin, color, speed, lift, seconds);
  }

  function updateSparks(dt) {
    const position = sparks.geometry.attributes.position;
    const color = sparks.geometry.attributes.color;
    for (let i = 0; i < MAX_SPARKS; i++) {
      if (sparks.life[i] <= 0) continue;
      sparks.life[i] -= dt;
      const left = Math.max(sparks.life[i] / sparks.span[i], 0);
      const hot = left ** 3 * 2.5;      // cœur blanc au départ, puis la couleur seule
      sparks.velocity[i * 3 + 1] -= 6.5 * dt;
      position.setXYZ(i,
        position.getX(i) + sparks.velocity[i * 3] * dt,
        Math.max(position.getY(i) + sparks.velocity[i * 3 + 1] * dt, 0.02),
        position.getZ(i) + sparks.velocity[i * 3 + 2] * dt);
      color.setXYZ(i, sparks.tint[i * 3] * left * 3.5 + hot, sparks.tint[i * 3 + 1] * left * 3.5 + hot, sparks.tint[i * 3 + 2] * left * 3.5 + hot);
    }
    position.needsUpdate = true;
    color.needsUpdate = true;
  }

  // Onde de choc : un anneau qui s'élargit sur le tapis quand l'étiquette frappe le cube.
  const ringGeometry = new THREE.RingGeometry(0.46, 0.54, 56).rotateX(-Math.PI / 2);
  const rings = [];
  function shockwave(position, color) {
    const material = new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const mesh = new THREE.Mesh(ringGeometry, material);
    mesh.position.set(position.x, beltY + 0.02, position.z);
    scene.add(mesh);
    rings.push({ mesh, material, age: 0 });
  }
  function updateRings(dt) {
    for (let i = rings.length - 1; i >= 0; i--) {
      const ring = rings[i];
      ring.age += dt / 0.6;
      ring.mesh.scale.setScalar(0.6 + 2.8 * (1 - (1 - ring.age) ** 3));
      ring.material.opacity = Math.max(0, 1 - ring.age) * 1.4;
      if (ring.age >= 1) {
        scene.remove(ring.mesh);
        ring.material.dispose();
        rings.splice(i, 1);
      }
    }
  }

  // Poussière en suspension, pour donner de la profondeur à la scène.
  const dustUniforms = { uTime: { value: 0 }, uSize: { value: 40 } };
  {
    const count = 150;
    const positions = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      positions.set([rand(-11, 11), rand(0, 5.5), rand(-5.5, 5)], i * 3);
      seeds[i] = Math.random();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    const dust = new THREE.Points(geometry, new THREE.ShaderMaterial({
      uniforms: dustUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `
        attribute float aSeed; uniform float uTime; uniform float uSize; varying float vAlpha;
        void main() {
          vec3 p = position;
          p.y = mod(p.y + uTime * (0.05 + 0.12 * aSeed), 5.5);
          p.x += sin(uTime * 0.3 + aSeed * 40.0) * 0.35;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uSize * (0.5 + aSeed) / -mv.z;
          vAlpha = (0.2 + 0.5 * aSeed) * smoothstep(0.0, 0.7, p.y) * smoothstep(5.5, 4.4, p.y);
        }`,
      fragmentShader: 'varying float vAlpha; void main() { gl_FragColor = vec4(0.35, 0.7, 1.0, vAlpha * smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5)) * 0.55); }',
    }));
    dust.frustumCulled = false;
    scene.add(dust);
  }

  // ---------------------------------------------------------------- deploys
  const deployGroup = new THREE.Group();
  scene.add(deployGroup);
  let deployBlocks = new Map();   // clé « service version » -> bloc
  let deploySignature = '';

  function rebuildDeploys(deploys) {
    const signature = deploys.map((d) => d.key).join('|');
    if (signature === deploySignature) return;
    deploySignature = signature;
    for (const block of deployBlocks.values()) disposeBlock(block);
    deployBlocks = new Map();
    deploys.forEach((deploy, i) => {
      const t = deploys.length > 1 ? i / (deploys.length - 1) : 0.5;
      const material = deployProto.material.clone();
      const mesh = new THREE.Mesh(deployProto.geometry, material);
      mesh.position.lerpVectors(anchor.deploy_a, anchor.deploy_b, t);
      const labelMaterial = new THREE.MeshBasicMaterial({ map: makeDeployTexture(deploy), transparent: true, toneMapped: false });
      const label = new THREE.Mesh(new THREE.PlaneGeometry(deployProto.size.x * 0.92, deployProto.size.y * 0.88), labelMaterial);
      label.position.z = deployProto.size.z / 2 + 0.01;
      mesh.add(label);
      deployGroup.add(mesh);
      deployBlocks.set(deploy.key, {
        mesh, material, labelMaterial, glow: 0, ping: { x: 0, v: 0 },
        // Les fils arrivent sous le bloc, au milieu : deux tickets, un même point.
        port: mesh.position.clone().add(new THREE.Vector3(0, -deployProto.size.y / 2, deployProto.size.z / 2)),
      });
    });
  }
  function disposeBlock(block) {
    deployGroup.remove(block.mesh);
    block.material.dispose();
    block.labelMaterial.map.dispose();
    block.labelMaterial.dispose();
    block.mesh.children[0].geometry.dispose();
  }

  // ---------------------------------------------------------------- tickets
  const tickets = new Map();
  const scanQueue = [];           // tickets triés qui attendent leur passage sous le portique
  let gantryBusy = false;
  let parkSequence = 0;
  let firstUpdate = true;
  let otherLabel = 'HORS';
  let time = 0;
  const labelGeometry = new THREE.PlaneGeometry(ticketProto.size.x * 0.86, ticketProto.size.y * 0.86);
  const haloGeometry = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);

  function createTicket(vm) {
    // Matériau du cube : gris à gauche du faisceau, émissif à droite. La frontière suit
    // la position monde, donc le cube s'allume exactement là où le faisceau le coupe.
    const material = ticketProto.material.clone();
    material.emissive = new THREE.Color(0x000000);
    material.emissiveIntensity = 1.1;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uScanX = scanUniform;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying float vWorldX;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWorldX = (modelMatrix * vec4(transformed, 1.0)).x;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vWorldX;\nuniform float uScanX;')
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          float lit = smoothstep(uScanX - 0.015, uScanX + 0.015, vWorldX);
          float scanEdge = 1.0 - smoothstep(0.0, 0.09, abs(vWorldX - uScanX));
          diffuseColor.rgb = mix(diffuseColor.rgb, emissive * 0.25, lit);
          totalEmissiveRadiance = totalEmissiveRadiance * lit + vec3(0.7, 0.93, 1.0) * scanEdge * 2.2;`);
    };
    material.customProgramCacheKey = () => 'triage-ticket';

    const mesh = new THREE.Mesh(ticketProto.geometry, material);
    const labelMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, toneMapped: false });
    const label = new THREE.Mesh(labelGeometry, labelMaterial);
    label.visible = false;
    mesh.add(label);
    // Halo posé sur le tapis sous le cube allumé ; il s'étire en traînée quand le cube file.
    const haloMaterial = new THREE.MeshBasicMaterial({ map: softDot, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const halo = new THREE.Mesh(haloGeometry, haloMaterial);
    scene.add(mesh, halo);
    return {
      vm, mesh, material, label, labelMaterial, halo, haloMaterial,
      color: new THREE.Color(),
      zone: 'queue',            // queue | main | side
      route: null,              // trajet en cours (passage sous le portique)
      home: new THREE.Vector3(),
      previous: new THREE.Vector3(),
      velocity: new THREE.Vector3(),
      heading: 0,               // direction de la traînée
      lift: { x: 0, v: 0 },     // hauteur au-dessus du tapis (chute à l'arrivée, saut dans la file)
      scale: { x: 1, v: 0 },
      scaleTarget: 1,
      tilt: 0,                  // le cube penche quand il accélère ou freine
      lit: 0,                   // 0 gris, 1 allumé : pilote le halo
      respawn: false, removing: false, hidden: false, showAt: 0,
      labelProgress: -1,        // -1 : pas d'étiquette ; 0..1 : en train de se plaquer
      squash: 0,                // écrasement quand l'étiquette frappe le cube
      thud: 0,                  // écrasement quand le cube retombe sur le tapis
      phase: rand(0, 6.3),
      threads: new Map(),
    };
  }

  const zoneFor = (vm) => (!vm.triaged ? 'queue' : vm.kind === 'incident' ? 'main' : 'side');

  function applyTriage(ticket) {
    ticket.color.set(colorFor(ticket.vm));
    ticket.material.emissive.copy(ticket.color);
    ticket.haloMaterial.color.copy(ticket.color);
    ticket.labelMaterial.map?.dispose();
    ticket.labelMaterial.map = makeTicketTexture(ticket.vm, ticket.vm.kind === 'incident' ? ticket.vm.severity ?? '?' : otherLabel);
    ticket.labelMaterial.needsUpdate = true;
  }

  function showLabel(ticket, animated) {
    ticket.label.visible = true;
    ticket.labelProgress = animated ? 0 : 1;
  }

  function clearTriage(ticket) {
    ticket.label.visible = false;
    ticket.labelProgress = -1;
    ticket.labelMaterial.opacity = 0;
    for (const thread of ticket.threads.values()) disposeThread(thread);
    ticket.threads.clear();
  }

  function park(ticket, zone) {
    ticket.zone = zone;
    ticket.parkOrder = ++parkSequence;
  }

  // Le cube apparaît au-dessus de l'entrée du tapis et y tombe.
  function dropIn(ticket) {
    ticket.hidden = false;
    ticket.mesh.visible = true;
    ticket.scaleTarget = 1;
    ticket.mesh.position.copy(onBelt(anchor.spawn));
    ticket.previous.copy(ticket.mesh.position);
    ticket.mesh.rotation.set(0, 0, 0);
    ticket.lift.x = DROP_HEIGHT;
    ticket.lift.v = 0;
  }

  function update(model) {
    rebuildDeploys(model.deploys);
    const relabel = Boolean(model.otherLabel) && model.otherLabel !== otherLabel;
    if (relabel) otherLabel = model.otherLabel;

    const seen = new Set();
    // Au chargement, les tickets déjà triés sont posés directement, les plus sévères au bout.
    const ordered = firstUpdate
      ? [...model.tickets].sort((a, b) => String(a.severity).localeCompare(String(b.severity)))
      : model.tickets;
    let arrivals = 0;
    for (const vm of ordered) {
      seen.add(vm.id);
      let ticket = tickets.get(vm.id);
      const wanted = zoneFor(vm);
      if (!ticket) {
        ticket = createTicket(vm);
        tickets.set(vm.id, ticket);
        if (firstUpdate) {
          if (wanted !== 'queue') {
            park(ticket, wanted);
            applyTriage(ticket);
            showLabel(ticket, false);
          }
          ticket.placed = false;          // positionné à sa place dès le prochain calcul des emplacements
        } else {
          ticket.placed = true;
          ticket.scale.x = 0;
          ticket.scaleTarget = 0;
          ticket.hidden = true;
          ticket.mesh.visible = false;
          ticket.showAt = time + arrivals++ * 0.16;
        }
      }
      const previous = ticket.vm;
      ticket.vm = vm;
      if (ticket.removing || ticket.respawn) continue;

      if (ticket.zone === 'queue') {
        if (wanted !== 'queue' && !scanQueue.includes(ticket) && !ticket.route) scanQueue.push(ticket);
      } else if (wanted === 'queue') {
        // Ticket repassé à « non trié » : il disparaît et revient au début du tapis.
        ticket.respawn = true;
        ticket.scaleTarget = 0;
        ticket.showAt = arrivals++ * 0.16;      // les retours s'échelonnent au lieu de tomber en bloc
      } else {
        if (wanted !== ticket.zone && !ticket.route) park(ticket, wanted);
        if (relabel || previous.severity !== vm.severity || previous.kind !== vm.kind || previous.labels.join() !== vm.labels.join()) {
          applyTriage(ticket);
        }
      }
    }
    for (const [id, ticket] of tickets) {
      if (!seen.has(id)) {
        ticket.removing = true;
        ticket.scaleTarget = 0;
      }
    }
    // Ordre de passage = ordre dans la file, pour qu'aucun cube n'en double un autre sans raison.
    scanQueue.sort((a, b) => queueRank(a) - queueRank(b));
    firstUpdate = false;
  }

  const ticketOrder = (ticket) => [...tickets.keys()].indexOf(ticket.vm.id);
  const queueRank = (ticket) => ticket.mesh.position.x * -1 + ticketOrder(ticket) * 1e-3;

  // Emplacements : file avant le portique, puis une rangée par voie, remplie depuis le bout.
  function row(from, to, count) {
    const length = from.distanceTo(to);
    const step = count > 1 ? Math.min(SLOT_SPACING, length / (count - 1)) : 0;
    const dir = to.clone().sub(from).normalize();
    return (i) => onBelt(from.clone().addScaledVector(dir, step * i));
  }

  function assignHomes() {
    const inZone = (zone) => [...tickets.values()].filter((t) => t.zone === zone && !t.removing);
    const waiting = inZone('queue');
    const pending = (t) => { const i = scanQueue.indexOf(t); return i === -1 ? Infinity : i; };
    waiting.sort((a, b) => pending(a) - pending(b) || a.vm.id.localeCompare(b.vm.id));
    // Ceux qui n'attendent pas le portique gardent l'ordre d'ouverture des tickets.
    const idle = waiting.filter((t) => pending(t) === Infinity).sort((a, b) => ticketOrder(a) - ticketOrder(b));
    const queue = [...waiting.filter((t) => pending(t) !== Infinity), ...idle];
    const queueSlot = row(anchor.queue_head, anchor.queue_tail, queue.length);
    queue.forEach((t, i) => t.home.copy(queueSlot(i)));

    for (const [zone, far, near] of [['main', anchor.main_b, anchor.main_a], ['side', anchor.side_b, anchor.side_a]]) {
      const parked = inZone(zone).sort((a, b) => a.parkOrder - b.parkOrder);
      const slot = row(far, near, parked.length);
      parked.forEach((t, i) => t.home.copy(slot(i)));
    }
    for (const ticket of tickets.values()) {
      if (ticket.placed === false) {
        ticket.mesh.position.copy(ticket.home);
        ticket.previous.copy(ticket.home);
        ticket.mesh.rotation.y = ticket.zone === 'side' ? sideYaw : 0;
        ticket.heading = ticket.mesh.rotation.y;
        ticket.placed = true;
      }
    }
  }

  // ---------------------------------------------------------------- trajet sous le portique
  // Le trajet est une courbe lisse passant par des jalons. Chaque jalon donne la vitesse de
  // croisière jusqu'à lui et, au besoin, ce qui se déclenche à son passage. Le cube rejoint
  // chaque vitesse progressivement et freine avant l'arrivée : aucun à-coup, aucun angle vif.
  function startScan(ticket) {
    const zone = zoneFor(ticket.vm);
    gantryBusy = true;
    applyTriage(ticket);
    park(ticket, zone);
    assignHomes();
    const at = (x) => new THREE.Vector3(x, beltY + cubeHalf, anchor.scan.z);
    const marks = [
      { at: ticket.mesh.position.clone() },
      { at: at(scanX - 0.95), speed: SPEED.approach, onPass: () => emit('scan', ticket) },
      {
        at: at(scanX), speed: SPEED.scan,
        onPass: () => {
          // Verdict : le portique prend la couleur de la sévérité.
          verdict.color.copy(ticket.color);
          verdict.until = time + 1.5;
          burst(new THREE.Vector3(scanX, beltY + cubeHalf * 2, 0), ticket.color, 22, { speed: 1.8, lift: 3.2 });
        },
      },
      { at: at(scanX + 0.6), speed: SPEED.scan },
      {
        at: onBelt(anchor.label), speed: SPEED.exit,
        onPass: () => {
          showLabel(ticket, true);
          emit('label', ticket);
          gantryBusy = false;
          if (zone === 'side') armOpen = true;
        },
      },
    ];
    if (zone === 'side') {
      marks.push({ at: onBelt(anchor.divert), speed: SPEED.exit, onPass: () => emit('divert', ticket) });
      marks.push({ at: onBelt(anchor.side_a), speed: SPEED.cruise, onPass: () => { armOpen = false; } });
    }
    marks.push({ at: ticket.home.clone(), speed: SPEED.cruise });

    const SAMPLES = 40;
    const curve = new THREE.CatmullRomCurve3(marks.map((m) => m.at), false, 'centripetal');
    const lengths = curve.getLengths((marks.length - 1) * SAMPLES);
    marks.forEach((mark, i) => { mark.s = lengths[i * SAMPLES]; });
    ticket.route = { curve, marks, total: lengths.at(-1), s: 0, v: 0, next: 1 };
    ticket.lift.x = 0;
    ticket.lift.v = 0;
  }

  function followRoute(ticket, dt) {
    const route = ticket.route;
    const heading = route.marks[Math.min(route.next, route.marks.length - 1)];
    // Vitesse visée : celle du tronçon, plafonnée par la distance de freinage restante.
    const braking = Math.sqrt(2 * 5.5 * Math.max(route.total - route.s, 0)) + 0.25;
    const before = route.v;
    route.v += (Math.min(heading.speed, braking) - route.v) * damp(5.5, dt);
    route.s = Math.min(route.s + route.v * dt, route.total);
    while (route.next < route.marks.length && route.s >= route.marks[route.next].s - 1e-4) {
      route.marks[route.next].onPass?.();
      route.next += 1;
    }
    const u = route.s / route.total;
    ticket.mesh.position.copy(route.curve.getPointAt(u));
    const tangent = route.curve.getTangentAt(u);
    const yaw = Math.atan2(-tangent.z, tangent.x);
    ticket.mesh.rotation.y += (yaw - ticket.mesh.rotation.y) * damp(12, dt);
    // Le cube se cabre à l'accélération et pique du nez au freinage.
    const lean = THREE.MathUtils.clamp(((route.v - before) / dt) * 0.012, -0.09, 0.09);
    ticket.tilt += (lean - ticket.tilt) * damp(8, dt);

    // Étincelles là où le faisceau traverse le cube.
    if (Math.abs(ticket.mesh.position.x - scanX) < cubeHalf) {
      for (let i = 0; i < 3; i++) {
        const origin = new THREE.Vector3(scanX, beltY + rand(0.1, cubeHalf * 2), rand(-cubeHalf, cubeHalf));
        spark(origin, Math.random() < 0.5 ? idleColor : ticket.color, 1.5, 2.2, 0.7);
      }
    }
    if (route.next >= route.marks.length) ticket.route = null;
  }

  function settle(ticket, dt) {
    const position = ticket.mesh.position;
    // Dans la file, un cube appelé au portique passe par-dessus ceux qui le séparent de la tête.
    const far = Math.abs(position.x - ticket.home.x) > 0.3;
    const lo = Math.min(position.x, ticket.home.x) + 0.2;
    const hi = Math.max(position.x, ticket.home.x) - 0.2;
    const hop = far && ticket.zone === 'queue' && [...tickets.values()].some(
      (other) => other !== ticket && other.zone === 'queue' && !other.hidden && other.mesh.position.x > lo && other.mesh.position.x < hi);
    const k = damp(5, dt);
    position.x += (ticket.home.x - position.x) * k;
    position.z += (ticket.home.z - position.z) * k;
    // Hauteur : ressort vers le tapis, avec un rebond à l'atterrissage.
    spring(ticket.lift, hop ? cubeHalf * 2.6 : 0, 30, 7, dt);
    ticket.lift.v -= (hop ? 0 : 9) * dt;
    if (ticket.lift.x < 0) {
      if (ticket.lift.v < -1.2) ticket.thud = Math.min(1, -ticket.lift.v / 12);
      ticket.lift.x = 0;
      ticket.lift.v *= -0.22;
    }
    position.y = ticket.home.y + ticket.lift.x;
    const yaw = ticket.zone === 'side' ? sideYaw : 0;
    ticket.mesh.rotation.y += (yaw - ticket.mesh.rotation.y) * damp(6, dt);
    ticket.tilt *= 1 - damp(8, dt);
  }

  function animateLabel(ticket, dt) {
    if (ticket.labelProgress < 0) return;
    const before = ticket.labelProgress;
    ticket.labelProgress = Math.min(1, ticket.labelProgress + dt / LABEL_SLAP_SECONDS);
    const t = ticket.labelProgress;
    if (before < 0.6 && t >= 0.6 && before > 0) {
      // L'étiquette touche le cube : il s'écrase, une onde part sur le tapis, des étincelles jaillissent.
      ticket.squash = 1;
      shockwave(ticket.mesh.position, ticket.color);
      const face = ticket.mesh.position.clone().add(new THREE.Vector3(0, 0, cubeHalf));
      burst(face, ticket.color, 26, { speed: 2.6, lift: 2.8 });
    }
    const landed = easeOutBack(t);
    ticket.label.position.z = ticketProto.size.z / 2 + 0.012 + (1 - landed) * 1.4;
    ticket.label.scale.setScalar(1 + (1 - landed) * 0.9);
    ticket.labelMaterial.opacity = Math.min(1, t * 2.5);
  }

  // Tout ce qui habille le cube une fois sa position connue : taille, inclinaison, halo, pulsation.
  function dress(ticket, dt) {
    const position = ticket.mesh.position;
    ticket.velocity.copy(position).sub(ticket.previous).divideScalar(dt).setY(0);
    ticket.previous.copy(position);
    const speed = ticket.velocity.length();
    if (speed > 0.4) ticket.heading = Math.atan2(-ticket.velocity.z, ticket.velocity.x);

    spring(ticket.scale, ticket.scaleTarget, 170, 15, dt);
    ticket.scale.x = Math.max(ticket.scale.x, 0);
    ticket.squash *= 1 - damp(9, dt);
    ticket.thud *= 1 - damp(10, dt);
    const size = Math.max(ticket.scale.x, 1e-3);
    ticket.mesh.scale.set(
      size * (1 + 0.1 * ticket.squash + 0.12 * ticket.thud),
      size * (1 + 0.1 * ticket.squash - 0.2 * ticket.thud),
      size * (1 - 0.22 * ticket.squash + 0.12 * ticket.thud));
    ticket.mesh.rotation.z = ticket.tilt;
    position.y -= cubeHalf * 0.2 * ticket.thud * size;      // écrasé, il reste posé sur le tapis

    // Un cube allumé respire ; un P0 pulse comme une alarme.
    const alarm = ticket.vm.kind === 'incident' && ticket.vm.severity === 'P0';
    ticket.material.emissiveIntensity = 1.1 + (alarm ? 0.4 * Math.sin(time * 6.5) : 0.1 * Math.sin(time * 2 + ticket.phase));

    const lit = position.x > scanX && ticket.zone !== 'queue' ? 1 : 0;
    ticket.lit += (lit - ticket.lit) * damp(6, dt);
    const stretch = Math.min(speed, 5) * 0.5;
    ticket.halo.visible = ticket.lit > 0.01;
    ticket.halo.rotation.y = ticket.heading;
    ticket.halo.scale.set(1.5 + stretch, 1, 1.35);
    ticket.halo.position.set(
      position.x - Math.cos(ticket.heading) * stretch * 0.42,
      beltY + 0.014,
      position.z + Math.sin(ticket.heading) * stretch * 0.42);
    ticket.haloMaterial.opacity = ticket.lit * size * (0.5 + Math.min(speed, 5) * 0.09);
  }

  function disposeTicket(ticket) {
    clearTriage(ticket);
    scene.remove(ticket.mesh, ticket.halo);
    ticket.material.dispose();
    ticket.haloMaterial.dispose();
    ticket.labelMaterial.map?.dispose();
    ticket.labelMaterial.dispose();
  }

  // ---------------------------------------------------------------- fils vers les deploys
  // Le fil est un tube dont la lumière circule du ticket vers le deploy.
  const threadTime = { value: 0 };
  const THREAD_SEGMENTS = 56;

  function createThread(ticket, block, complete) {
    const material = new THREE.ShaderMaterial({
      uniforms: { uTime: threadTime, uColor: { value: ticket.color.clone() } },
      vertexShader: PLAIN_VERTEX,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor; varying vec2 vUv;
        void main() {
          float flow = fract(vUv.x * 7.0 - uTime * 1.5);
          float dash = smoothstep(0.0, 0.1, flow) * smoothstep(0.5, 0.2, flow);
          gl_FragColor = vec4(uColor * (0.7 + 2.6 * dash), 1.0);
        }`,
    });
    const tube = new THREE.Mesh(new THREE.BufferGeometry(), material);
    scene.add(tube);
    return { tube, material, block, progress: complete ? 1 : 0, done: complete, from: new THREE.Vector3(Infinity), curve: null };
  }

  function disposeThread(thread) {
    scene.remove(thread.tube);
    thread.tube.geometry.dispose();
    thread.material.dispose();
  }

  function updateThreads(ticket, dt) {
    const parked = ticket.zone !== 'queue' && !ticket.route && !ticket.respawn && !ticket.removing && !ticket.hidden;
    const wanted = parked ? ticket.vm.deploys.filter((key) => deployBlocks.has(key)) : [];
    for (const [key, thread] of ticket.threads) {
      if (!wanted.includes(key) || thread.block !== deployBlocks.get(key)) {
        disposeThread(thread);
        ticket.threads.delete(key);
      }
    }
    for (const key of wanted) {
      if (!ticket.threads.has(key)) ticket.threads.set(key, createThread(ticket, deployBlocks.get(key), ticket.instant));
    }
    const from = ticket.mesh.position.clone().add(new THREE.Vector3(0, cubeHalf, 0));
    let growing = 0;
    for (const thread of ticket.threads.values()) {
      thread.material.uniforms.uColor.value.copy(ticket.color);
      if (from.distanceToSquared(thread.from) > 1e-6) {
        thread.from.copy(from);
        const to = thread.block.port;
        // Le fil monte sans dépasser le bloc : il arrive par-dessous et ne masque pas son libellé.
        const mid = from.clone().lerp(to, 0.5);
        mid.y = to.y - 0.25;
        thread.curve = new THREE.QuadraticBezierCurve3(from.clone(), mid, to);
        thread.tube.geometry.dispose();
        thread.tube.geometry = new THREE.TubeGeometry(thread.curve, THREAD_SEGMENTS, 0.024, 6, false);
      }
      thread.progress = Math.min(1, thread.progress + dt / THREAD_GROW_SECONDS);
      const eased = 1 - (1 - thread.progress) ** 2;
      const index = thread.tube.geometry.index;
      thread.tube.geometry.setDrawRange(0, (index.count / THREAD_SEGMENTS) * Math.round(THREAD_SEGMENTS * eased));
      if (thread.progress >= 1) {
        if (!thread.done) {
          // Le fil touche le deploy : le bloc sursaute et crache quelques étincelles.
          thread.done = true;
          thread.block.ping.v = 3.2;
          burst(thread.block.port, ticket.color, 18, { speed: 1.6, lift: 1.4, seconds: 0.8 });
          emit('link', ticket);
        }
        thread.block.linked = true;
      } else {
        growing += 1;
        spark(thread.curve.getPoint(eased), ticket.color, 0.5, 0.6, 0.3);   // la pointe du fil scintille
      }
    }
    return growing;
  }

  // ---------------------------------------------------------------- caméra
  const cameraBase = new THREE.Vector3(0.4, 1.35, -0.2);
  const cameraTarget = cameraBase.clone();
  function frameCamera(focus, dt) {
    const { clientWidth: width, clientHeight: height } = container;
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    const halfWidthFov = Math.atan(Math.tan(halfFov) * (width / height));
    // Assez loin pour voir tout le tapis en largeur, et le mur des deploys en hauteur.
    const distance = Math.max(9.6 / Math.tan(halfWidthFov), 4.0 / Math.tan(halfFov));
    // Le regard glisse légèrement vers le cube en mouvement.
    const wantedX = cameraBase.x + (focus ? (focus.x - cameraBase.x) * 0.07 : 0);
    cameraTarget.x += (wantedX - cameraTarget.x) * damp(1.6, dt);
    const azimuth = Math.sin(time * 0.12) * 0.07;
    const elevation = THREE.MathUtils.degToRad(25 + Math.sin(time * 0.09) * 0.6);
    camera.position.set(
      cameraTarget.x + distance * Math.sin(azimuth) * Math.cos(elevation),
      cameraTarget.y + distance * Math.sin(elevation),
      cameraTarget.z + distance * Math.cos(azimuth) * Math.cos(elevation),
    );
    camera.lookAt(cameraTarget);
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = container;
    if (!width || !height) return;
    renderer.setSize(width, height);
    composer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    dustUniforms.uSize.value = height * renderer.getPixelRatio() * 0.075;
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  resize();

  // ---------------------------------------------------------------- boucle
  const clock = new THREE.Clock();
  let busy = false;

  function tick() {
    const dt = Math.min(clock.getDelta(), 0.05);
    time += dt;

    assignHomes();
    const next = scanQueue[0];
    if (next && !gantryBusy) {
      if (zoneFor(next.vm) === 'queue' || next.removing) scanQueue.shift();
      else if (!next.hidden && next.scale.x > 0.95 && next.lift.x < 0.05 && next.mesh.position.distanceTo(next.home) < 0.06) startScan(scanQueue.shift());
    }

    let moving = 0;
    let growing = 0;
    let unsettled = false;
    let scanBoost = 0;
    let focus = null;
    for (const block of deployBlocks.values()) block.linked = false;
    for (const [id, ticket] of tickets) {
      if (ticket.hidden) {
        unsettled = true;
        if (time < ticket.showAt) continue;
        dropIn(ticket);
      }
      if (ticket.route) {
        followRoute(ticket, dt);
        moving += 1;
        focus ??= ticket.mesh.position;
        scanBoost = Math.max(scanBoost, 1 - Math.abs(ticket.mesh.position.x - scanX) / 1.2);
      } else {
        settle(ticket, dt);
      }
      dress(ticket, dt);
      if (ticket.scale.x < 0.03 && ticket.respawn) {
        // Disparu : il attend son tour hors champ, puis retombe à l'entrée du tapis.
        clearTriage(ticket);
        ticket.respawn = false;
        ticket.zone = 'queue';
        ticket.hidden = true;
        ticket.mesh.visible = false;
        ticket.halo.visible = false;
        ticket.lit = 0;                 // sinon le halo de l'ancienne couleur suivrait le cube à son retour
        ticket.showAt += time;
        ticket.scale.x = 0;
        ticket.scale.v = 0;
      } else if (ticket.scale.x < 0.03 && ticket.removing) {
        disposeTicket(ticket);
        tickets.delete(id);
        continue;
      }
      if (ticket.respawn || ticket.scale.x < 0.95 || ticket.lift.x > 0.05) unsettled = true;
      animateLabel(ticket, dt);
      growing += updateThreads(ticket, dt);
      ticket.instant = false;
    }

    for (const block of deployBlocks.values()) {
      block.glow += ((block.linked ? 1 : 0) - block.glow) * damp(4, dt);
      spring(block.ping, 0, 220, 14, dt);
      block.mesh.scale.setScalar(1 + 0.5 * block.ping.x);
      block.material.emissiveIntensity = 0.3 + block.glow * 0.9;
      block.labelMaterial.color.setScalar(0.55 + block.glow * 0.45);
    }

    // Tapis et portique.
    beltDrive += ((moving ? 1 : 0) - beltDrive) * damp(2.5, dt);
    for (const belt of belts) {
      belt.uOffset.value += beltDrive * dt * 2.2;
      belt.uGlow.value = beltDrive;
      belt.uTime.value = time;
    }
    const boost = beamUniforms.uBoost;
    boost.value += (Math.max(0, scanBoost) - boost.value) * damp(9, dt);
    accent.lerp(time < verdict.until ? verdict.color : idleColor, damp(7, dt));
    beamUniforms.uTime.value = time;
    beamUniforms.uColor.value.copy(accent);
    gantryGlow.emissive.copy(accent);
    gantryGlow.emissiveIntensity = gantryIdle * (1 + 1.4 * boost.value);
    scanLight.color.copy(accent);
    scanLight.intensity = 1.5 + boost.value * 6;
    floorUniforms.uAccent.value.copy(accent);
    floorUniforms.uBoost.value = boost.value;
    spring(armAngle, armOpen ? sideYaw : 0, 110, 12, dt);
    arm.rotation.y = armAngle.x;

    threadTime.value = time;
    dustUniforms.uTime.value = time;
    updateSparks(dt);
    updateRings(dt);

    const nowBusy = gantryBusy || scanQueue.length > 0 || moving > 0 || growing > 0 || unsettled;
    if (nowBusy !== busy) emit(nowBusy ? 'busy' : 'settled');
    busy = nowBusy;

    frameCamera(focus, dt);
    composer.render();
  }
  // Hors de l'écran (carte du dashboard défilée), la scène ne consomme rien.
  const visibility = new IntersectionObserver(([entry]) => renderer.setAnimationLoop(entry.isIntersecting ? tick : null));
  visibility.observe(container);

  return {
    update(model) {
      const initial = firstUpdate;
      update(model);
      if (initial) for (const ticket of tickets.values()) ticket.instant = true;   // fils déjà tendus au chargement
    },
    dispose() {
      renderer.setAnimationLoop(null);
      resizeObserver.disconnect();
      visibility.disconnect();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

// -------------------------------------------------------------------- textures
function canvasTexture(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d'), width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

// Tache lumineuse douce : sert aux étincelles et au halo des cubes.
function makeSoftDotTexture() {
  return canvasTexture(128, 128, (ctx, w, h) => {
    const gradient = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
    gradient.addColorStop(0.35, 'rgba(255, 255, 255, 0.45)');
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
  });
}

function fitText(ctx, text, maxWidth, size, weight = 700) {
  do {
    ctx.font = `${weight} ${size}px ${FONT}`;
    size -= 2;
  } while (ctx.measureText(text).width > maxWidth && size > 8);
}

// Étiquette plaquée sur le cube : sévérité en grand, identifiant, premier label.
function makeTicketTexture(vm, text) {
  const color = colorFor(vm);
  return canvasTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = 'rgba(6, 8, 13, 0.9)';
    ctx.beginPath();
    ctx.roundRect(6, 6, w - 12, h - 12, 18);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    fitText(ctx, text, w - 50, 118, 800);
    ctx.fillText(text, w / 2, 96);
    ctx.fillStyle = '#f2f5fa';
    fitText(ctx, vm.id, w - 36, 40);
    ctx.fillText(vm.id, w / 2, 178);
    // Le label le plus parlant : le service suspecté, sinon le premier label métier.
    const tag = (vm.labels.find((l) => l.startsWith('service:'))?.slice(8)
      ?? vm.labels.find((l) => l !== 'triaged' && l !== 'not-an-incident'));
    if (tag) {
      ctx.fillStyle = '#9aa7bd';
      fitText(ctx, tag, w - 40, 26, 500);
      ctx.fillText(tag, w / 2, 218);
    }
  });
}

function makeDeployTexture(deploy) {
  return canvasTexture(512, 256, (ctx, w) => {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#6fd6ff';
    ctx.font = `600 24px ${FONT}`;
    ctx.fillText('D E P L O Y', w / 2, 40);
    ctx.fillStyle = '#f2f5fa';
    fitText(ctx, deploy.service, w - 30, 84);
    ctx.fillText(deploy.service, w / 2, 112);
    ctx.fillStyle = '#b9c6dc';
    ctx.font = `700 64px ${FONT}`;
    ctx.fillText(deploy.version, w / 2, 196);
  });
}
