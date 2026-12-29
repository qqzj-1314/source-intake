import {request} from './bridge';
const button = document.querySelector('button')!;
const feedback = document.querySelector('output')!;
button.addEventListener('click', async () => {
  if (button.disabled) return;
  feedback.textContent = '正在定位工作区…';
  button.disabled = true;
  try {
    await request('openDesk');
    feedback.textContent = '';
  } catch (err) {
    feedback.textContent = (err as Error).message;
  } finally {
    button.disabled = false;
  }
});
