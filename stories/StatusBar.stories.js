import page from '../index.html?raw';
import '../js/status-bar.js';

const states = {
  Update: { update: true },
  Offline: { notice: 'offline' },
  SavedData: { notice: 'saved' },
  FeedUnavailable: { notice: 'unavailable' },
  Retrying: { notice: 'saved', retrying: true },
};

function statusBar(state, width) {
  const frame = document.createElement('div');
  frame.className = 'story-status';
  frame.style.width = `${width}px`;
  frame.style.maxWidth = '100%';
  // Clone production markup rather than keeping a separate demo component.
  const markup = new DOMParser().parseFromString(page, 'text/html');
  frame.append(markup.getElementById('updateBanner'));
  // Stories may mount several bars; remove duplicate IDs after binding them.
  const ids = ['updateBanner', 'updateBtn', 'statusDismissBtn', 'statusMessage'];
  const dom = Object.fromEntries(ids.map(id => [id, frame.querySelector(`#${id}`)]));
  ids.forEach(id => dom[id].removeAttribute('id'));
  const render = state => globalThis.TripStatusBar.render(dom, { visible: true, ...state });
  render(state);
  return { frame, dom, render };
}

function render(args) {
  const wrapper = document.createElement('section');
  wrapper.className = 'story-frame';
  const { frame, dom, render } = statusBar(states[args.state], args.width);
  dom.statusDismissBtn.onclick = () => globalThis.TripStatusBar.render(dom, { visible: false });
  dom.updateBtn.onclick = () => render({ notice: 'saved', retrying: true });
  wrapper.append(frame);
  return wrapper;
}

export default {
  title: 'Trip Cams/Status bar', render,
  args: { state: 'Update', width: 390 },
  argTypes: { state: { control: 'select', options: Object.keys(states) }, width: { control: { type: 'range', min: 280, max: 1024, step: 1 } } },
};
export const Update = {};
export const Offline = { args: { state: 'Offline' } };
export const SavedData = { args: { state: 'SavedData' } };
export const FeedUnavailable = { args: { state: 'FeedUnavailable' } };
export const Retrying = { args: { state: 'Retrying' } };
export const NarrowPhone = { args: { state: 'SavedData', width: 280 } };
export const AllStates = {
  render(args) {
    const wrapper = document.createElement('section');
    wrapper.className = 'story-frame';
    for (const [name, state] of Object.entries(states)) {
      const heading = document.createElement('h2');
      heading.textContent = name;
      const bar = statusBar(state, args.width);
      wrapper.append(heading, bar.frame);
    }
    return wrapper;
  },
  play: async ({ canvasElement }) => {
    for (const bar of canvasElement.querySelectorAll('.update-banner')) {
      if (bar.getBoundingClientRect().height !== 56) throw new Error('Status bar changed height');
      if (bar.scrollWidth > bar.clientWidth) throw new Error('Status bar overflows');
    }
  },
};
export const Transition = {
  render(args) {
    const wrapper = document.createElement('section');
    wrapper.className = 'story-frame';
    const bar = statusBar(states.SavedData, args.width);
    const button = document.createElement('button');
    button.className = 'story-switch'; button.textContent = 'Next status';
    let index = 0;
    button.onclick = () => bar.render(Object.values(states)[++index % Object.keys(states).length]);
    wrapper.append(bar.frame, document.createElement('br'), button);
    return wrapper;
  },
};
