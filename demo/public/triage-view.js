// Branche la scène 3D du centre de tri sur le dashboard.
// app.js publie le modèle dans `window.triageModel` et émet « triage-model » à chaque changement.
import { createTriageScene } from './triage-scene.js';

const stage = document.getElementById('triage-stage');

document.getElementById('btn-triage-fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else stage.requestFullscreen();
});

try {
  const onEvent = (detail) => document.dispatchEvent(new CustomEvent('triage-fx', { detail }));   // sounds live in fun.js
  const scene = await createTriageScene(stage, { onEvent });
  const push = () => window.triageModel && scene.update(window.triageModel);
  document.addEventListener('triage-model', push);
  document.addEventListener('triage-activity', ({ detail }) => scene.inspect(detail));   // l'agent va là où il lit
  push();
} catch (error) {
  // Le reste du dashboard ne dépend pas de la 3D : on signale et on s'arrête là.
  console.error(error);
  const message = document.createElement('p');
  message.className = 'triage-error';
  message.textContent = t('err.scene', { message: error.message });
  stage.append(message);
}
