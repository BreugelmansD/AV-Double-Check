const nameEl = document.getElementById('myName');
const alwaysEl = document.getElementById('showAlways');
const robotEl = document.getElementById('showRobot');
const statusEl = document.getElementById('status');

chrome.storage.sync.get({ myName: '', showAlways: true, showRobot: true }).then((s) => {
  nameEl.value = s.myName;
  alwaysEl.checked = s.showAlways;
  robotEl.checked = s.showRobot;
});

document.getElementById('save').addEventListener('click', async () => {
  await chrome.storage.sync.set({ myName: nameEl.value.trim(), showAlways: alwaysEl.checked, showRobot: robotEl.checked });
  statusEl.textContent = 'Bewaard ✓';
  setTimeout(() => { statusEl.textContent = ''; }, 2000);
});
