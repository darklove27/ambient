/* Ambient Soundscape Mixer
 * Все аудиослои синтезируются на лету через Web Audio API — аудиофайлы не нужны.
 */
'use strict';

const CHANNEL_IDS = ['rain', 'wind', 'thunder', 'tones'];
const POMODORO = { work: 25 * 60, break: 5 * 60 };
const STORAGE_KEY = 'ambient-soundscape-presets-v1';

const BUILT_IN_PRESETS = [
  {
    id: 'storm',
    name: 'Гроза в лесу',
    description: 'Мягкий дождь, дальний гром и спокойный фон.',
    volumes: { rain: 38, wind: 18, thunder: 22, tones: 6 },
  },
  {
    id: 'focus',
    name: 'Глубокий фокус',
    description: 'Ненавязчивый ветер и тонкий бинауральный ритм.',
    volumes: { rain: 12, wind: 9, thunder: 5, tones: 16 },
  },
  {
    id: 'rain',
    name: 'Тихий дождь',
    description: 'Лёгкий ровный шум дождя для спокойного вечера.',
    volumes: { rain: 32, wind: 5, thunder: 0, tones: 0 },
  },
];

const audioButton = document.querySelector('#audioToggle');
const audioButtonLabel = document.querySelector('#audioButtonLabel');
const audioButtonIcon = document.querySelector('#audioButtonIcon');
const audioHint = document.querySelector('#audioHint');
const signalStatus = document.querySelector('#signalStatus');
const signalLabel = document.querySelector('#signalLabel');
const presetSelect = document.querySelector('#presetSelect');
const presetDescription = document.querySelector('#presetDescription');
const presetForm = document.querySelector('#presetForm');
const presetName = document.querySelector('#presetName');
const presetFeedback = document.querySelector('#presetFeedback');

const channelState = Object.fromEntries(CHANNEL_IDS.map((id) => [id, { muted: false, solo: false }]));
const channelNodes = {};
let audioContext = null;
let masterGain = null;
let analyser = null;
let audioIsRunning = false;
let masterIsDucked = false;

const timerState = {
  phase: 'work',
  running: false,
  remaining: POMODORO.work,
  deadline: 0,
  intervalId: null,
};

const timerDisplay = document.querySelector('#timerDisplay');
const timerProgress = document.querySelector('#timerProgress');
const timerMode = document.querySelector('#timerMode');
const timerCaption = document.querySelector('#timerCaption');
const timerToggle = document.querySelector('#timerToggle');
const timerToggleLabel = document.querySelector('#timerToggleLabel');

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getChannelVolume(id) {
  return Number(document.querySelector(`[data-channel="${id}"].volume-slider`).value) / 100;
}

function setParamSmooth(param, value, time = 0.035) {
  if (!audioContext || !param) return;
  const now = audioContext.currentTime;
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, time);
}

function rampMasterGain(target, duration = 2.4) {
  if (!masterGain || !audioContext) return;
  const now = audioContext.currentTime;
  const gain = masterGain.gain;
  // A short scheduled ramp avoids clicks when Pomodoro changes phase or playback toggles.
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(gain.value, now);
  gain.linearRampToValueAtTime(target, now + duration);
}

function updateMasterGain(duration = 2.4) {
  // Keep the app's output level separate from the timer's fade/duck state.
  // That way a timer fade never changes the user's channel slider settings.
  rampMasterGain(masterIsDucked ? 0 : 0.82, duration);
}

function updateChannelGains() {
  const soloed = CHANNEL_IDS.filter((id) => channelState[id].solo);
  CHANNEL_IDS.forEach((id) => {
    const node = channelNodes[id];
    const state = channelState[id];
    const isAudible = !state.muted && (soloed.length === 0 || state.solo);
    const volume = isAudible ? getChannelVolume(id) : 0;
    if (node) setParamSmooth(node.gain.gain, volume);

    const card = document.querySelector(`[data-channel-card="${id}"]`);
    card.classList.toggle('is-muted', state.muted || (soloed.length > 0 && !state.solo));
    card.classList.toggle('is-solo', state.solo && !state.muted);
  });
}

function updateChannelUI(id) {
  const muteButton = document.querySelector(`[data-action="mute"][data-channel="${id}"]`);
  const soloButton = document.querySelector(`[data-action="solo"][data-channel="${id}"]`);
  muteButton.setAttribute('aria-pressed', String(channelState[id].muted));
  soloButton.setAttribute('aria-pressed', String(channelState[id].solo));
  updateChannelGains();
}

/* Noise is produced once into a short looping AudioBuffer. A looped buffer is much
 * cheaper than creating random samples in the animation loop and works in real time. */
function makeNoiseBuffer(context, kind) {
  const duration = 3;
  const frameCount = Math.floor(context.sampleRate * duration);
  const buffer = context.createBuffer(1, frameCount, context.sampleRate);
  const data = buffer.getChannelData(0);

  if (kind === 'white') {
    for (let i = 0; i < frameCount; i += 1) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  // Paul Kellet's lightweight pink-noise filter: filtered white noise has a
  // natural, wind-like spectrum with more energy in the lower frequencies.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < frameCount; i += 1) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
    data[i] = clamp(pink, -1, 1);
  }
  return buffer;
}

function connectNoiseChannel(context, { kind, channelGain, filterType, frequency, q = 0.7, wind = false }) {
  const source = context.createBufferSource();
  source.buffer = makeNoiseBuffer(context, kind);
  source.loop = true;

  const filter = context.createBiquadFilter();
  filter.type = filterType;
  filter.frequency.value = frequency;
  filter.Q.value = q;
  source.connect(filter);

  if (wind) {
    // Slowly moving gain makes the pink-noise layer breathe like a light breeze.
    const shapeGain = context.createGain();
    shapeGain.gain.value = 0.8;
    const lfo = context.createOscillator();
    const lfoDepth = context.createGain();
    lfo.frequency.value = 0.09;
    lfoDepth.gain.value = 0.18;
    lfo.connect(lfoDepth);
    lfoDepth.connect(shapeGain.gain);
    filter.connect(shapeGain);
    shapeGain.connect(channelGain);
    lfo.start();
  } else {
    filter.connect(channelGain);
  }

  source.start();
  return source;
}

function createAudioGraph() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error('Этот браузер не поддерживает Web Audio API.');

  audioContext = new AudioContextClass();
  masterGain = audioContext.createGain();
  analyser = audioContext.createAnalyser();
  // Time-domain data is used below to draw the actual summed waveform.
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.84;
  masterGain.gain.value = masterIsDucked ? 0 : 0.82;
  masterGain.connect(analyser);
  analyser.connect(audioContext.destination);

  CHANNEL_IDS.forEach((id) => {
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    gain.connect(masterGain);
    channelNodes[id] = { gain };
  });

  // Rain: white noise shaped into a soft, broadband patter rather than harsh static.
  connectNoiseChannel(audioContext, {
    kind: 'white', channelGain: channelNodes.rain.gain,
    filterType: 'lowpass', frequency: 7200, q: 0.45,
  });
  const rainHighpass = audioContext.createBiquadFilter();
  rainHighpass.type = 'highpass';
  rainHighpass.frequency.value = 260;
  // Place the high-pass in the rain path by keeping its output level gentle.
  // (The low-pass rain layer remains connected too, preserving a wide rain texture.)
  // A separate, quiet filtered copy adds clarity without changing the slider behavior.
  const rainCopy = audioContext.createBufferSource();
  rainCopy.buffer = makeNoiseBuffer(audioContext, 'white');
  rainCopy.loop = true;
  const rainCopyGain = audioContext.createGain();
  rainCopyGain.gain.value = 0.17;
  rainCopy.connect(rainHighpass);
  rainHighpass.connect(rainCopyGain);
  rainCopyGain.connect(channelNodes.rain.gain);
  rainCopy.start();

  connectNoiseChannel(audioContext, {
    kind: 'pink', channelGain: channelNodes.wind.gain,
    filterType: 'lowpass', frequency: 1050, q: 0.55, wind: true,
  });

  // Two quiet oscillators make the low drone; a low-pass keeps it soft on small speakers.
  const droneFilter = audioContext.createBiquadFilter();
  droneFilter.type = 'lowpass';
  droneFilter.frequency.value = 165;
  droneFilter.connect(channelNodes.thunder.gain);
  [48, 73].forEach((frequency, index) => {
    const oscillator = audioContext.createOscillator();
    const partialGain = audioContext.createGain();
    oscillator.type = index === 0 ? 'sine' : 'triangle';
    oscillator.frequency.value = frequency;
    partialGain.gain.value = index === 0 ? 0.17 : 0.055;
    oscillator.connect(partialGain);
    partialGain.connect(droneFilter);
    oscillator.start();
  });

  // Separate hard-panned sine waves reach the left and right ears at slightly
  // different frequencies. The small frequency offset creates the binaural beat.
  [-1, 1].forEach((pan, index) => {
    const oscillator = audioContext.createOscillator();
    const toneGain = audioContext.createGain();
    const panner = audioContext.createStereoPanner();
    oscillator.type = 'sine';
    oscillator.frequency.value = index === 0 ? 220 : 224;
    toneGain.gain.value = 0.12;
    panner.pan.value = pan;
    oscillator.connect(toneGain);
    toneGain.connect(panner);
    panner.connect(channelNodes.tones.gain);
    oscillator.start();
  });

  updateChannelGains();
}

function setAudioButtonState(isPlaying) {
  audioIsRunning = isPlaying;
  audioButton.setAttribute('aria-pressed', String(isPlaying));
  audioButton.classList.toggle('is-playing', isPlaying);
  audioButtonLabel.textContent = isPlaying ? 'Приостановить микс' : 'Запустить микс';
  audioButtonIcon.innerHTML = isPlaying
    ? '<svg viewBox="0 0 20 20" fill="none"><path d="M6.5 5.5v9m7-9v9" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" /></svg>'
    : '<svg viewBox="0 0 20 20" fill="none"><path d="M7 4.8v10.4L15 10 7 4.8Z" fill="currentColor" /></svg>';
  signalStatus.classList.toggle('is-live', isPlaying);
  signalLabel.textContent = isPlaying ? 'МИКС АКТИВЕН' : 'ОЖИДАНИЕ';
  audioHint.textContent = isPlaying ? 'Звуковой ландшафт готов' : 'Нажми, чтобы включить звуки';
}

async function toggleAudio() {
  try {
    if (!audioContext) createAudioGraph();
    if (audioIsRunning && audioContext.state === 'running') {
      await audioContext.suspend();
      setAudioButtonState(false);
      return;
    }
    if (audioContext.state === 'suspended') await audioContext.resume();
    const playing = audioContext.state === 'running';
    setAudioButtonState(playing);
    if (playing) updateMasterGain(0.35);
  } catch (error) {
    audioHint.textContent = error.message || 'Не удалось запустить звук';
    audioButtonLabel.textContent = 'Попробовать снова';
  }
}

document.querySelectorAll('.volume-slider').forEach((slider) => {
  slider.addEventListener('input', () => {
    const value = Number(slider.value);
    slider.style.setProperty('--range-fill', `${value}%`);
    document.querySelector(`output[for="${slider.id}"]`).textContent = `${String(value).padStart(2, '0')}%`;
    updateChannelGains();
  });
});

document.querySelectorAll('.state-button').forEach((button) => {
  button.addEventListener('click', () => {
    const id = button.dataset.channel;
    const action = button.dataset.action;
    channelState[id][action === 'mute' ? 'muted' : 'solo'] = !channelState[id][action === 'mute' ? 'muted' : 'solo'];
    updateChannelUI(id);
  });
});

audioButton.addEventListener('click', toggleAudio);

function readCustomPresets() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((preset) => preset && typeof preset.name === 'string' && preset.volumes);
  } catch {
    return [];
  }
}

function writeCustomPresets(presets) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
    return true;
  } catch {
    return false;
  }
}

function allPresets() {
  return [...BUILT_IN_PRESETS, ...readCustomPresets()];
}

function populatePresetOptions(selectedValue = presetSelect.value) {
  const custom = readCustomPresets();
  presetSelect.replaceChildren();
  const builtInGroup = document.createElement('optgroup');
  builtInGroup.label = 'Коллекция Ambient';
  BUILT_IN_PRESETS.forEach((preset) => {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = preset.name;
    builtInGroup.append(option);
  });
  presetSelect.append(builtInGroup);

  if (custom.length) {
    const customGroup = document.createElement('optgroup');
    customGroup.label = 'Мои миксы';
    custom.forEach((preset, index) => {
      const option = document.createElement('option');
      option.value = `custom-${index}`;
      option.textContent = preset.name;
      customGroup.append(option);
    });
    presetSelect.append(customGroup);
  }
  if ([...presetSelect.options].some((option) => option.value === selectedValue)) presetSelect.value = selectedValue;
}

function applyPreset(preset) {
  if (!preset) return;
  CHANNEL_IDS.forEach((id) => {
    const slider = document.querySelector(`[data-channel="${id}"].volume-slider`);
    const value = clamp(Number(preset.volumes[id]) || 0, 0, 100);
    slider.value = String(value);
    slider.style.setProperty('--range-fill', `${value}%`);
    document.querySelector(`output[for="${slider.id}"]`).textContent = `${String(value).padStart(2, '0')}%`;
  });
  presetDescription.textContent = preset.description || 'Сохранённый микс — настрой его под себя.';
  updateChannelGains();
}

presetSelect.addEventListener('change', () => {
  const selected = allPresets().find((preset) => preset.id === presetSelect.value)
    || readCustomPresets()[Number(presetSelect.value.replace('custom-', ''))];
  applyPreset(selected);
  presetFeedback.textContent = '';
});

presetForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = presetName.value.trim();
  if (!name) {
    presetFeedback.textContent = 'Введи название микса.';
    presetName.focus();
    return;
  }

  const custom = readCustomPresets();
  const preset = {
    id: `custom-${Date.now()}`,
    name,
    description: 'Твой собственный звуковой ландшафт.',
    volumes: Object.fromEntries(CHANNEL_IDS.map((id) => [id, Math.round(getChannelVolume(id) * 100)])),
  };
  // A repeated name updates the existing entry instead of creating duplicates.
  const existingIndex = custom.findIndex((item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  if (existingIndex >= 0) custom[existingIndex] = preset;
  else custom.push(preset);

  if (!writeCustomPresets(custom)) {
    presetFeedback.textContent = 'Не удалось сохранить: проверь настройки хранилища браузера.';
    return;
  }
  populatePresetOptions(`custom-${custom.length - 1}`);
  // If an existing item was updated, select its actual new position.
  const actualIndex = custom.findIndex((item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  presetSelect.value = `custom-${actualIndex}`;
  presetDescription.textContent = preset.description;
  presetFeedback.textContent = 'Микс сохранён в этом браузере.';
  presetName.value = '';
});

function formatTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
  const seconds = (totalSeconds % 60).toString().padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function renderTimer() {
  const duration = POMODORO[timerState.phase];
  timerDisplay.textContent = formatTime(timerState.remaining);
  timerProgress.style.transform = `scaleX(${duration ? timerState.remaining / duration : 0})`;
  timerMode.textContent = timerState.phase === 'work' ? 'ФОКУС' : 'ОТДЫХ';
  timerMode.classList.toggle('mode-break', timerState.phase === 'break');
  timerCaption.textContent = timerState.phase === 'work' ? 'Время для глубокой работы' : 'Пауза и восстановление';
  timerToggleLabel.textContent = timerState.running ? 'Пауза' : (timerState.phase === 'work' ? 'Начать фокус' : 'Начать отдых');
  timerToggle.classList.toggle('is-playing', timerState.running);
}

function finishTimerPhase() {
  const finishedPhase = timerState.phase;
  if (finishedPhase === 'work') {
    masterIsDucked = true;
    updateMasterGain(4.5);
    timerState.phase = 'break';
    timerState.remaining = POMODORO.break;
  } else {
    masterIsDucked = false;
    updateMasterGain(2.8);
    timerState.phase = 'work';
    timerState.remaining = POMODORO.work;
  }
  // Keep Pomodoro cycling automatically; audio remains gently faded during rest.
  timerState.deadline = Date.now() + timerState.remaining * 1000;
  renderTimer();
}

function tickTimer() {
  timerState.remaining = Math.max(0, Math.ceil((timerState.deadline - Date.now()) / 1000));
  if (timerState.remaining === 0) finishTimerPhase();
  else renderTimer();
}

timerToggle.addEventListener('click', () => {
  if (timerState.running) {
    timerState.remaining = Math.max(0, Math.ceil((timerState.deadline - Date.now()) / 1000));
    timerState.running = false;
    window.clearInterval(timerState.intervalId);
    timerState.intervalId = null;
  } else {
    timerState.running = true;
    timerState.deadline = Date.now() + timerState.remaining * 1000;
    timerState.intervalId = window.setInterval(tickTimer, 200);
  }
  renderTimer();
});

document.querySelector('#timerReset').addEventListener('click', () => {
  window.clearInterval(timerState.intervalId);
  timerState.intervalId = null;
  timerState.running = false;
  timerState.phase = 'work';
  timerState.remaining = POMODORO.work;
  timerState.deadline = 0;
  masterIsDucked = false;
  updateMasterGain(1.5);
  renderTimer();
});

/* The canvas is sized in device pixels (not CSS pixels) for a crisp waveform on
 * retina displays. Analyser data is sampled every animation frame and smoothed
 * by the analyser itself to avoid a jagged, flickering line. */
const canvas = document.querySelector('#visualizer');
const canvasContext = canvas.getContext('2d');
let waveformData = null;
let canvasWidth = 0;
let canvasHeight = 0;
let animationTime = 0;

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvasWidth = Math.max(1, Math.floor(rect.width * dpr));
  canvasHeight = Math.max(1, Math.floor(rect.height * dpr));
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
}

function drawVisualizer() {
  requestAnimationFrame(drawVisualizer);
  if (!canvasWidth || !canvasHeight) resizeCanvas();
  animationTime += 0.012;

  const width = canvasWidth;
  const height = canvasHeight;
  const centerY = height * 0.48;
  const amplitude = height * 0.29;
  canvasContext.clearRect(0, 0, width, height);

  if (analyser) {
    if (!waveformData || waveformData.length !== analyser.fftSize) waveformData = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(waveformData);
  }

  const points = 180;
  const values = [];
  for (let i = 0; i < points; i += 1) {
    let sample;
    if (waveformData) {
      const index = Math.floor((i / (points - 1)) * (waveformData.length - 1));
      sample = (waveformData[index] - 128) / 128;
    } else {
      sample = Math.sin(i * 0.09 + animationTime) * 0.035 + Math.sin(i * 0.025 - animationTime * 0.7) * 0.025;
    }
    values.push(sample);
  }

  const gradient = canvasContext.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, 'rgba(94, 195, 208, .42)');
  gradient.addColorStop(.48, 'rgba(117, 230, 223, .95)');
  gradient.addColorStop(1, 'rgba(169, 154, 255, .52)');

  canvasContext.beginPath();
  values.forEach((sample, index) => {
    const x = (index / (points - 1)) * width;
    const y = centerY - sample * amplitude;
    if (index === 0) canvasContext.moveTo(x, y);
    else {
      const prevSample = values[index - 1];
      const previousX = ((index - 1) / (points - 1)) * width;
      const previousY = centerY - prevSample * amplitude;
      const midX = (previousX + x) / 2;
      const midY = (previousY + y) / 2;
      canvasContext.quadraticCurveTo(previousX, previousY, midX, midY);
    }
  });
  canvasContext.lineTo(width, centerY - values[values.length - 1] * amplitude);
  canvasContext.strokeStyle = gradient;
  canvasContext.lineWidth = Math.max(1.2, height * 0.012);
  canvasContext.shadowColor = 'rgba(117, 230, 223, .48)';
  canvasContext.shadowBlur = 13;
  canvasContext.stroke();
  canvasContext.shadowBlur = 0;

  canvasContext.lineTo(width, centerY);
  canvasContext.lineTo(0, centerY);
  canvasContext.closePath();
  const fill = canvasContext.createLinearGradient(0, centerY - amplitude, 0, centerY + amplitude);
  fill.addColorStop(0, 'rgba(117, 230, 223, .09)');
  fill.addColorStop(1, 'rgba(117, 230, 223, 0)');
  canvasContext.fillStyle = fill;
  canvasContext.fill();
}

window.addEventListener('resize', resizeCanvas, { passive: true });
resizeCanvas();
requestAnimationFrame(drawVisualizer);

populatePresetOptions('storm');
applyPreset(BUILT_IN_PRESETS[0]);
renderTimer();
