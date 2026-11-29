'use strict';

// Téléchargements de modèles : lignes de progression, pause, reprise et arrêt.

// Téléchargements, par nom : leur ligne et leur état. Une ligne en pause reste
// affichée jusqu'à sa reprise ou son arrêt. `followed` : repris après un
// rechargement, donc suivi par interrogation, sans flux de cette page.
const pulls = new Map();
let pollTimer = null;
let polling = false;

function pullIndicator() {
  const busy = [...pulls.values()].some((entry) => entry.active);
  $('pull-dot').hidden = !busy;
  $('show-models').title = busy ? 'Modèles · téléchargement en cours' : 'Modèles';
  $('progress').hidden = !$('progress').children.length;
}

function pullRow(model) {
  const row = element('div', 'pull');
  const bar = element('progress');
  bar.max = 100;
  bar.setAttribute('aria-label', `Téléchargement de ${model}`);
  bar.removeAttribute('value');
  const pause = element('button', 'send pause');
  pause.type = 'button';
  pause.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-pause"/></svg>';
  const stop = element('button', 'send stop');
  stop.type = 'button';
  stop.setAttribute('aria-label', `Arrêter le téléchargement de ${model}`);
  stop.title = 'Arrêter le téléchargement';
  stop.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-stop"/></svg>';
  const label = element('span', 'muted', `Préparation de ${model}`);
  row.append(bar, pause, stop, label);
  return { row, bar, label, pause, stop, active: false, pausing: false, stopping: null, followed: false };
}

// Ajoute la ligne d'un téléchargement à la liste.
function addRow(model, followed) {
  const entry = pullRow(model);
  entry.followed = followed;
  pulls.set(model, entry);
  entry.pause.onclick = () => (entry.active ? pauseDownload(model, entry) : pull(model));
  entry.stop.onclick = () => stopDownload(model, entry);
  $('progress').append(entry.row);
  return entry;
}

// Bouton de pause, ou de reprise quand le téléchargement est en pause.
function setPauseButton(entry, paused) {
  const { pause } = entry;
  pause.disabled = false;
  const text = paused ? 'Reprendre le téléchargement' : 'Mettre le téléchargement en pause';
  pause.setAttribute('aria-label', text);
  pause.title = text;
  pause.querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
}

async function pauseDownload(model, entry) {
  entry.pausing = true;
  entry.pause.disabled = true;
  entry.label.textContent = `${model} : mise en pause…`;
  try {
    await api('/api/models/pause', 'POST', { model });
  } catch (error) {
    entry.pausing = false;
    entry.pause.disabled = false;
    notice(readable(error));
  }
}

function pausedDownload(model, entry) {
  entry.pausing = false;
  entry.active = false;
  setPauseButton(entry, true);
  entry.label.textContent = `${model} : en pause, les fichiers sont gardés`;
  pullIndicator();
}

// Efface les fichiers d'un téléchargement arrêté et affiche l'avancement de la suppression.
async function deleteModelFiles(model, entry) {
  let removed = null;
  try {
    await readLines(await api('/api/models/pull', 'DELETE', { model }), (data) => {
      if ('removed' in data) {
        removed = data.removed;
      } else if (data.total) {
        const percent = Math.floor((data.done / data.total) * 100);
        entry.bar.value = percent;
        entry.label.textContent = `${model} : suppression des fichiers, ${percent} %`;
      }
    });
  } catch (error) {
    // Déjà fini ou serveur injoignable : le dire, sans prétendre avoir supprimé.
    notice(readable(error));
    return null;
  }
  return removed;
}

function stopDownload(model, entry) {
  entry.stop.disabled = true;
  entry.pause.disabled = true;
  entry.bar.hidden = false;
  entry.bar.value = 0;
  entry.label.textContent = `${model} : arrêt, suppression des fichiers…`;
  entry.stopping = deleteModelFiles(model, entry);
  // Sans flux de cette page, ou en pause : la fin se règle ici. Sinon, `pull` s'en charge.
  if (!entry.active || entry.followed) void endDownload(model, entry);
}

// Fin d'un téléchargement arrêté : la ligne dit si ses fichiers ont été effacés.
async function endDownload(model, entry) {
  const removed = await entry.stopping;
  pulls.delete(model);
  entry.active = false;
  entry.stop.hidden = true;
  entry.pause.hidden = true;
  if (removed === true) {
    entry.bar.hidden = true;
    entry.label.textContent = `${model} : téléchargement arrêté, fichiers supprimés.`;
    setTimeout(() => { entry.row.remove(); pullIndicator(); }, 4000);
  } else {
    entry.row.remove();
    if (removed === false) notice(`Téléchargement de ${model} arrêté, mais ses fichiers partiels n'ont pas pu être supprimés.`);
  }
  pullIndicator();
  void refreshModels();
}

// Retire les lignes suivies absentes de la liste : terminées pendant que la page était fermée.
function dropFinished(list) {
  const names = new Set(list.map((info) => info.model));
  for (const [model, entry] of pulls) {
    if (entry.followed && !entry.stopping && !names.has(model)) {
      pulls.delete(model);
      entry.row.remove();
      void refreshModels();
    }
  }
}

// Met à jour la ligne d'un téléchargement dont cette page ne reçoit pas le flux.
function showFollowed({ model, paused, progress }) {
  const entry = pulls.get(model) || addRow(model, true);
  if (!entry.followed || entry.stopping) return;
  if (paused) {
    pausedDownload(model, entry);
    return;
  }
  entry.active = true;
  setPauseButton(entry, false);
  if (progress?.total) {
    const percent = Math.floor(((progress.completed || 0) / progress.total) * 100);
    entry.bar.value = percent;
    entry.label.textContent = `${model} : fichier en cours, ${percent} % de ${size(progress.total)}`;
  } else {
    entry.label.textContent = `${model} : ${progress?.status || 'en cours'}`;
  }
}

// Demande les téléchargements au serveur : après un rechargement, ils reprennent
// leur place, et leur progression continue de s'afficher. La question n'est reposée
// que tant qu'un téléchargement avance ; sinon `refreshModels` la repose au retour sur la page.
async function pollPulls() {
  if (polling) return;
  polling = true;
  let list;
  try {
    list = (await (await api('/api/models/pulls')).json()).pulls;
  } catch {
    clearTimeout(pollTimer);
    // Coupure pendant un suivi : réessayer.
    if ([...pulls.values()].some((entry) => entry.followed && entry.active)) pollTimer = setTimeout(pollPulls, 3000);
    return;
  } finally {
    polling = false;
  }
  dropFinished(list);
  list.forEach(showFollowed);
  pullIndicator();
  // Une seule question en attente à la fois.
  clearTimeout(pollTimer);
  if (list.some((info) => !info.paused)) pollTimer = setTimeout(pollPulls, 1500);
}

async function pull(model) {
  let entry = pulls.get(model);
  // Relancer pendant la suppression ferait retirer la ligne du nouveau téléchargement.
  if (entry?.stopping) {
    notice(`${model} : attendez la fin de la suppression.`);
    return;
  }
  if (entry?.active) {
    notice(`${model} se télécharge déjà.`);
    return;
  }
  if (!entry) entry = addRow(model, false);
  Object.assign(entry, { active: true, pausing: false, stopping: null, followed: false });
  entry.bar.hidden = false;
  entry.stop.hidden = false;
  entry.stop.disabled = false;
  entry.pause.hidden = false;
  setPauseButton(entry, false);
  entry.label.textContent = `Préparation de ${model}`;
  pullIndicator();
  renderCatalog();
  $('progress').scrollIntoView({ block: 'nearest' });
  notice('');
  let success = false;
  try {
    await readLines(await api('/api/models/pull', 'POST', { model }), (data) => {
      success = data.status === 'success';
      if (!data.total || entry.stopping || entry.pausing) return;
      const percent = Math.floor(((data.completed || 0) / data.total) * 100);
      entry.bar.value = percent;
      // Ollama compte fichier par fichier, pas pour le modèle entier.
      entry.label.textContent = `${model} : fichier en cours, ${percent} % de ${size(data.total)}`;
    });
    if (!success && !entry.stopping && !entry.pausing) throw new Error(`Le téléchargement de ${model} s'est interrompu.`);
    if (success && $('add-name').value.trim() === model) $('add-name').value = '';
  } catch (error) {
    if (!entry.stopping && !entry.pausing) notice(readable(error));
  }
  entry.active = false;
  if (entry.stopping) return endDownload(model, entry);
  if (entry.pausing) return pausedDownload(model, entry);
  pulls.delete(model);
  entry.row.remove();
  pullIndicator();
  void refreshModels();
}
