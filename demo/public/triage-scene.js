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
// fils) est créé ici.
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
const SLOT_SPACING = 0.95;      // écart entre deux cubes à l'arrêt
const SCAN_HALF_WIDTH = 0.6;    // zone où le cube ralentit sous le faisceau
const SPEED = { approach: 3.0, scan: 1.3, cruise: 3.6 };
const THREAD_GROW_SECONDS = 0.9;
const LABEL_SLAP_SECONDS = 0.38;
const FONT = '"SF Mono", "JetBrains Mono", Menlo, Consolas, monospace';

const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
const easeOutBack = (t) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2;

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
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.6, 0.55));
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
  const onBelt = (p) => new THREE.Vector3(p.x, p.y + cubeHalf, p.z);

  // Tapis : texture à chevrons qui défile quand des cubes circulent.
  const beltTexture = makeBeltTexture();
  const belts = ['belt_main_surface', 'belt_side_surface'].map((name) => {
    const mesh = part(name);
    mesh.geometry.computeBoundingBox();
    const length = mesh.geometry.boundingBox.getSize(new THREE.Vector3()).x;
    const map = beltTexture.clone();
    map.repeat.set(length / 0.8, 1);
    mesh.material = new THREE.MeshStandardMaterial({ map, roughness: 0.85, metalness: 0.1 });
    return map;
  });
  let beltSpeed = 0;

  // Faisceau du portique.
  const beam = part('gantry_beam');
  const beamUniforms = { uTime: { value: 0 }, uBoost: { value: 0 } };
  beam.material = new THREE.ShaderMaterial({
    uniforms: beamUniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `
      uniform float uTime; uniform float uBoost; varying vec2 vUv;
      void main() {
        float lines = 0.5 + 0.5 * sin(vUv.y * 70.0 - uTime * 5.0);
        float sweep = smoothstep(0.12, 0.0, abs(vUv.y - fract(uTime * 0.45)));
        float edges = smoothstep(0.0, 0.06, vUv.x) * smoothstep(1.0, 0.94, vUv.x);
        float alpha = (0.10 + 0.10 * lines + 0.35 * sweep) * edges * (1.0 + 2.2 * uBoost);
        gl_FragColor = vec4(vec3(0.25, 0.8, 1.0) * (1.0 + uBoost), alpha);
      }`,
  });
  const scanX = anchor.scan.x;
  const scanUniform = { value: scanX };
  const scanLight = new THREE.PointLight(0x55ccff, 0, 6, 1.6);
  scanLight.position.set(scanX, anchor.scan.y + 1.4, 0);
  scene.add(scanLight);

  // Aiguillage : le bras pivote pour s'aligner sur la voie latérale.
  const arm = part('diverter_arm');
  const sideDir = anchor.side_b.clone().sub(anchor.divert).setY(0).normalize();
  const sideYaw = Math.atan2(-sideDir.z, sideDir.x);
  let armOpen = false;

  // ---------------------------------------------------------------- deploys
  const deployGroup = new THREE.Group();
  scene.add(deployGroup);
  let deployBlocks = new Map();   // clé « service@version » -> bloc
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
        mesh, material, labelMaterial, glow: 0, ping: 0,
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
  const labelGeometry = new THREE.PlaneGeometry(ticketProto.size.x * 0.86, ticketProto.size.y * 0.86);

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
          float scanEdge = 1.0 - smoothstep(0.0, 0.07, abs(vWorldX - uScanX));
          diffuseColor.rgb = mix(diffuseColor.rgb, emissive * 0.25, lit);
          totalEmissiveRadiance = totalEmissiveRadiance * lit + vec3(0.6, 0.9, 1.0) * scanEdge * 1.8;`);
    };
    material.customProgramCacheKey = () => 'triage-ticket';

    const mesh = new THREE.Mesh(ticketProto.geometry, material);
    const labelMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, toneMapped: false });
    const label = new THREE.Mesh(labelGeometry, labelMaterial);
    label.visible = false;
    mesh.add(label);
    scene.add(mesh);
    return {
      vm, mesh, material, label, labelMaterial,
      zone: 'queue',            // queue | main | side
      path: null,               // trajet scripté en cours (passage sous le portique)
      home: new THREE.Vector3(),
      hop: false,
      parkOrder: 0,
      scale: 1, scaleTarget: 1,
      respawn: false, removing: false,
      labelProgress: -1,        // -1 : pas d'étiquette ; 0..1 : en train de se plaquer
      squash: 0,                // écrasement du cube quand l'étiquette le frappe
      threads: new Map(),
    };
  }

  const zoneFor = (vm) => (!vm.triaged ? 'queue' : vm.kind === 'incident' ? 'main' : 'side');

  function applyTriage(ticket) {
    ticket.material.emissive.set(colorFor(ticket.vm));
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

  function update(model) {
    rebuildDeploys(model.deploys);
    const relabel = Boolean(model.otherLabel) && model.otherLabel !== otherLabel;
    if (relabel) otherLabel = model.otherLabel;

    const seen = new Set();
    // Au chargement, les tickets déjà triés sont posés directement, les plus sévères au bout.
    const ordered = firstUpdate
      ? [...model.tickets].sort((a, b) => String(a.severity).localeCompare(String(b.severity)))
      : model.tickets;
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
          ticket.mesh.position.copy(onBelt(anchor.spawn));
          ticket.placed = true;
          ticket.scale = 0;
        }
      }
      const previous = ticket.vm;
      ticket.vm = vm;
      if (ticket.removing || ticket.respawn) continue;

      if (ticket.zone === 'queue') {
        if (wanted !== 'queue' && !scanQueue.includes(ticket) && !ticket.path) scanQueue.push(ticket);
      } else if (wanted === 'queue') {
        // Ticket repassé à « non trié » : il disparaît et revient au début du tapis.
        ticket.respawn = true;
        ticket.scaleTarget = 0;
      } else {
        if (wanted !== ticket.zone && !ticket.path) park(ticket, wanted);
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
        ticket.mesh.rotation.y = ticket.zone === 'side' ? sideYaw : 0;
        ticket.placed = true;
      }
    }
  }

  function startScan(ticket) {
    const zone = zoneFor(ticket.vm);
    gantryBusy = true;
    applyTriage(ticket);
    park(ticket, zone);
    assignHomes();
    const y = ticket.mesh.position.y;
    const at = (x) => new THREE.Vector3(x, y, anchor.scan.z);
    ticket.path = [
      { to: at(scanX - SCAN_HALF_WIDTH), speed: SPEED.approach, onArrive: () => emit('scan', ticket) },
      { to: at(scanX + SCAN_HALF_WIDTH), speed: SPEED.scan },
      {
        to: onBelt(anchor.label), speed: SPEED.approach,
        onArrive: () => {
          showLabel(ticket, true);
          emit('label', ticket);
          gantryBusy = false;
          if (zone === 'side') armOpen = true;
        },
      },
    ];
    if (zone === 'side') {
      ticket.path.push({ to: onBelt(anchor.divert), speed: SPEED.cruise, onArrive: () => emit('divert', ticket) });
      ticket.path.push({ to: onBelt(anchor.side_a), speed: SPEED.cruise, yaw: sideYaw, onArrive: () => { armOpen = false; } });
    }
    ticket.path.push({ to: ticket.home, speed: SPEED.cruise, yaw: zone === 'side' ? sideYaw : 0 });
  }

  function followPath(ticket, dt) {
    let budget = dt;
    while (ticket.path && budget > 0) {
      const leg = ticket.path[0];
      const remaining = ticket.mesh.position.distanceTo(leg.to);
      const step = leg.speed * budget;
      if (step < remaining) {
        ticket.mesh.position.lerp(leg.to, step / remaining);
        budget = 0;
      } else {
        ticket.mesh.position.copy(leg.to);
        budget -= remaining / leg.speed;
        leg.onArrive?.();
        ticket.path.shift();
        if (ticket.path.length === 0) ticket.path = null;
      }
      if (leg.yaw !== undefined) ticket.mesh.rotation.y += (leg.yaw - ticket.mesh.rotation.y) * damp(8, dt);
    }
  }

  function settle(ticket, dt) {
    const position = ticket.mesh.position;
    // Dans la file, un cube appelé au portique passe par-dessus ceux qui le séparent de la tête.
    const far = Math.abs(position.x - ticket.home.x) > 0.3;
    const lo = Math.min(position.x, ticket.home.x) + 0.2;
    const hi = Math.max(position.x, ticket.home.x) - 0.2;
    ticket.hop = far && ticket.zone === 'queue' && [...tickets.values()].some(
      (other) => other !== ticket && other.zone === 'queue' && other.mesh.position.x > lo && other.mesh.position.x < hi);
    const k = damp(5, dt);
    position.x += (ticket.home.x - position.x) * k;
    position.z += (ticket.home.z - position.z) * k;
    position.y += (ticket.home.y + (ticket.hop ? cubeHalf * 2.6 : 0) - position.y) * damp(9, dt);
    const yaw = ticket.zone === 'side' ? sideYaw : 0;
    ticket.mesh.rotation.y += (yaw - ticket.mesh.rotation.y) * damp(6, dt);
  }

  function animateLabel(ticket, dt) {
    if (ticket.labelProgress < 0) return;
    const before = ticket.labelProgress;
    ticket.labelProgress = Math.min(1, ticket.labelProgress + dt / LABEL_SLAP_SECONDS);
    const t = ticket.labelProgress;
    if (before < 0.6 && t >= 0.6) ticket.squash = 1;   // l'étiquette touche le cube
    const landed = easeOutBack(t);
    ticket.label.position.z = ticketProto.size.z / 2 + 0.012 + (1 - landed) * 1.4;
    ticket.label.scale.setScalar(1 + (1 - landed) * 0.9);
    ticket.labelMaterial.opacity = Math.min(1, t * 2.5);
  }

  // ---------------------------------------------------------------- fils vers les deploys
  const pulseGeometry = new THREE.SphereGeometry(0.06, 12, 8);

  function createThread(ticket, block, complete) {
    const color = new THREE.Color(colorFor(ticket.vm)).multiplyScalar(1.6);
    const material = new THREE.MeshBasicMaterial({ color, toneMapped: false });
    const tube = new THREE.Mesh(new THREE.BufferGeometry(), material);
    const pulse = new THREE.Mesh(pulseGeometry, new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    scene.add(tube, pulse);
    return { tube, pulse, material, block, progress: complete ? 1 : 0, done: complete, from: new THREE.Vector3(Infinity), curve: null, phase: Math.random() };
  }

  function disposeThread(thread) {
    scene.remove(thread.tube, thread.pulse);
    thread.tube.geometry.dispose();
    thread.material.dispose();
    thread.pulse.material.dispose();
  }

  function updateThreads(ticket, dt, time) {
    const parked = ticket.zone !== 'queue' && !ticket.path && !ticket.respawn && !ticket.removing;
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
    for (const thread of ticket.threads.values()) {
      thread.material.color.set(colorFor(ticket.vm)).multiplyScalar(1.6);
      if (from.distanceToSquared(thread.from) > 1e-6) {
        thread.from.copy(from);
        const to = thread.block.port;
        // Le fil monte sans dépasser le bloc : il arrive par-dessous et ne masque pas son libellé.
        const mid = from.clone().lerp(to, 0.5);
        mid.y = to.y - 0.25;
        thread.curve = new THREE.QuadraticBezierCurve3(from.clone(), mid, to);
        thread.tube.geometry.dispose();
        thread.tube.geometry = new THREE.TubeGeometry(thread.curve, 48, 0.022, 6, false);
      }
      thread.progress = Math.min(1, thread.progress + dt / THREAD_GROW_SECONDS);
      const index = thread.tube.geometry.index;
      thread.tube.geometry.setDrawRange(0, Math.floor((index.count / 48) * Math.round(48 * thread.progress)));
      // Une fois le fil tendu, une impulsion le parcourt du ticket vers le deploy.
      const done = thread.progress >= 1;
      if (done && !thread.done) {
        thread.done = true;
        thread.block.ping = 1;
        emit('link', ticket);
      }
      if (!done) growing += 1;
      thread.pulse.visible = done;
      if (done) thread.pulse.position.copy(thread.curve.getPoint((time * 0.45 + thread.phase) % 1));
      if (done) thread.block.linked = true;
    }
  }

  // ---------------------------------------------------------------- boucle
  const cameraTarget = new THREE.Vector3(0.4, 1.35, -0.2);
  function frameCamera(time) {
    const { clientWidth: width, clientHeight: height } = container;
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    const halfWidthFov = Math.atan(Math.tan(halfFov) * (width / height));
    // Assez loin pour voir tout le tapis en largeur, et le mur des deploys en hauteur.
    const distance = Math.max(9.6 / Math.tan(halfWidthFov), 4.0 / Math.tan(halfFov));
    const azimuth = Math.sin(time * 0.12) * 0.07;
    const elevation = THREE.MathUtils.degToRad(25);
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
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  resize();

  const clock = new THREE.Clock();
  let time = 0;
  let growing = 0;      // fils en train de se tendre, recompté à chaque image
  let busy = false;

  function tick() {
    const dt = Math.min(clock.getDelta(), 0.05);
    time += dt;

    assignHomes();
    const next = scanQueue[0];
    if (next && !gantryBusy) {
      if (zoneFor(next.vm) === 'queue' || next.removing) scanQueue.shift();
      else if (next.scale > 0.98 && next.mesh.position.distanceTo(next.home) < 0.04) startScan(scanQueue.shift());
    }

    let moving = 0;
    growing = 0;
    let scanBoost = 0;
    for (const block of deployBlocks.values()) block.linked = false;
    for (const [id, ticket] of tickets) {
      if (ticket.path) {
        followPath(ticket, dt);
        moving += 1;
        scanBoost = Math.max(scanBoost, 1 - Math.abs(ticket.mesh.position.x - scanX) / 1.1);
      } else {
        settle(ticket, dt);
      }
      ticket.scale += (ticket.scaleTarget - ticket.scale) * damp(9, dt);
      ticket.squash *= 1 - damp(9, dt);
      const size = Math.max(ticket.scale, 1e-3);
      ticket.mesh.scale.set(size * (1 + 0.1 * ticket.squash), size * (1 + 0.1 * ticket.squash), size * (1 - 0.22 * ticket.squash));
      if (ticket.scale < 0.02 && ticket.respawn) {
        clearTriage(ticket);
        ticket.respawn = false;
        ticket.zone = 'queue';
        ticket.scaleTarget = 1;
        ticket.mesh.position.copy(onBelt(anchor.spawn));
        ticket.mesh.rotation.y = 0;
      } else if (ticket.scale < 0.02 && ticket.removing) {
        clearTriage(ticket);
        scene.remove(ticket.mesh);
        ticket.material.dispose();
        ticket.labelMaterial.map?.dispose();
        ticket.labelMaterial.dispose();
        tickets.delete(id);
        continue;
      }
      animateLabel(ticket, dt);
      updateThreads(ticket, dt, time);
      ticket.instant = false;
    }

    for (const block of deployBlocks.values()) {
      block.glow += ((block.linked ? 1 : 0) - block.glow) * damp(4, dt);
      block.ping *= 1 - damp(5, dt);
      block.mesh.scale.setScalar(1 + 0.07 * block.ping);
      block.material.emissiveIntensity = 0.3 + block.glow * 0.9;
      block.labelMaterial.color.setScalar(0.55 + block.glow * 0.45);
    }
    beltSpeed += ((moving ? 1 : 0) - beltSpeed) * damp(3, dt);
    for (const map of belts) map.offset.x -= beltSpeed * dt * 1.6;
    beamUniforms.uTime.value = time;
    beamUniforms.uBoost.value += (Math.max(0, scanBoost) - beamUniforms.uBoost.value) * damp(10, dt);
    scanLight.intensity = 1.5 + beamUniforms.uBoost.value * 5;
    arm.rotation.y += ((armOpen ? sideYaw : 0) - arm.rotation.y) * damp(7, dt);

    const nowBusy = gantryBusy || scanQueue.length > 0 || moving > 0 || growing > 0
      || [...tickets.values()].some((ticket) => ticket.respawn || ticket.scale < 0.98);
    if (nowBusy !== busy) emit(nowBusy ? 'busy' : 'settled');
    busy = nowBusy;

    frameCamera(time);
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

function makeBeltTexture() {
  const texture = canvasTexture(128, 128, (ctx, w, h) => {
    ctx.fillStyle = '#0c0f15';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#1b2230';
    ctx.lineWidth = 7;
    for (const x of [-64, 0, 64]) {
      ctx.beginPath();
      ctx.moveTo(x + 30, 10);
      ctx.lineTo(x + 70, h / 2);
      ctx.lineTo(x + 30, h - 10);
      ctx.stroke();
    }
  });
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  return texture;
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
