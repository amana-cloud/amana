const menuButton = document.querySelector('.menu-toggle');
const nav = document.querySelector('.main-nav');

const openMenuLabel = menuButton.getAttribute('aria-label');

menuButton?.addEventListener('click', () => {
  const isOpen = menuButton.getAttribute('aria-expanded') === 'true';
  menuButton.setAttribute('aria-expanded', String(!isOpen));
  menuButton.setAttribute('aria-label', isOpen ? openMenuLabel : menuButton.dataset.closeLabel);
  nav.classList.toggle('is-open', !isOpen);
});

nav?.querySelectorAll('a').forEach((link) => {
  link.addEventListener('click', () => {
    nav.classList.remove('is-open');
    menuButton?.setAttribute('aria-expanded', 'false');
    menuButton?.setAttribute('aria-label', openMenuLabel);
  });
});

const tabs = [...document.querySelectorAll('.showcase-tab')];
const panel = document.querySelector('#panel-preview');
const mobileSource = document.querySelector('#preview-mobile');
const image = document.querySelector('#preview-image');
const title = document.querySelector('#preview-title');
const description = document.querySelector('#preview-description');

function activateTab(tab) {
  tabs.forEach((item) => {
    const active = item === tab;
    item.setAttribute('aria-selected', String(active));
    item.tabIndex = active ? 0 : -1;
  });
  panel.setAttribute('aria-labelledby', tab.id);
  mobileSource.srcset = tab.dataset.mobile;
  image.src = tab.dataset.image;
  image.alt = tab.dataset.alt;
  title.textContent = tab.dataset.title;
  description.textContent = tab.dataset.description;
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextIndex = event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[nextIndex].focus();
    activateTab(tabs[nextIndex]);
  });
});
