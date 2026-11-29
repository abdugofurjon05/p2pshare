// Runs inside the sandbox (see viewer.html). It accepts one file from the p2pshare page that opened it.
const stage = document.getElementById('stage');

function showNote(text) {
  const note = document.createElement('p');
  note.className = 'note';
  note.textContent = text;
  stage.replaceChildren(note);
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return; // only the p2pshare page may send us a file
  const { kind, blob, type } = event.data ?? {};
  if (kind !== 'show' || !(blob instanceof Blob) || typeof type !== 'string') return;

  let media;
  if (type.startsWith('video/')) media = Object.assign(document.createElement('video'), { controls: true, autoplay: true });
  else if (type.startsWith('audio/')) media = Object.assign(document.createElement('audio'), { controls: true, autoplay: true });
  else if (type.startsWith('image/')) media = Object.assign(document.createElement('img'), { alt: '' });
  else return showNote('This kind of file cannot be shown here.');

  media.addEventListener('error', () => showNote('Chrome cannot play this file. Save it and open it with your own player.'));
  media.src = URL.createObjectURL(blob);
  stage.replaceChildren(media);
});
