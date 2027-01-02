import type { ReactElement } from 'react';

const icons = {
  plus: 'M5 12h14M12 5v14',
  arrowUp: 'M12 20V4m-7 7 7-7 7 7',
  file: 'M6 2h8l5 5v15H5V2h1Zm7 0v6h6M8 12h8M8 16h6',
  paperclip: 'M20 11 10 21a6 6 0 0 1-8-8L13 2a4 4 0 0 1 6 6L8 19a2 2 0 0 1-3-3L15 6',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm-2 14 6-6 5 5 3-3 4 4M15 7a1.5 1.5 0 1 0 .01 0',
  shield: 'M12 2 4 5v6c0 5 3.6 9 8 11 4.4-2 8-6 8-11V5l-8-3Zm-3 10 2 2 4-5',
  table: 'M3 4h18v16H3zM3 10h18M3 15h18M10 10v10',
  expand: 'M4 10V4h6m4 0h6v6m0 4v6h-6M4 14v6h6',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0-4v6c0 4 6 2 6-2a10 10 0 1 0-5 8.7',
  list: 'M9 5h12M9 12h12M9 19h12M3 5l1 1 2-2m-3 8 1 1 2-2m-3 8 1 1 2-2',
  quote: 'M10 5H3v8h4l-2 6h3l2-6V5Zm11 0h-7v8h4l-2 6h3l2-6V5Z',
  inbox: 'M3 13l3-9h12l3 9v6H3zM3 13h5l2 3h4l2-3h5M9 9h6',
  pause: 'M8 5v14M16 5v14',
  branch: 'M6 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM6 8v8m0 0a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM6 13.5h6a6 6 0 0 0 6-6M15.5 5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z',
  edit: 'M14 5l5 5M4 15 16 3a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L9 20l-6 1z',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  pin: 'M14 3l7 7-2 1-1 5-2 2L6 8l2-2 5-1zM11 13l-7 7',
  unpin: 'M3 3l18 18M10 6l3-1 1-2 7 7-2 1-1 4M6 8l10 10M11 13l-7 7',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.2 15.2 21 21',
  adjust: 'M4 7h4m4 0h8M4 17h8m4 0h4M8 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m4 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  tasks: 'M4 5h16v11H9l-5 4V5ZM8 9h8M8 13h5',
  parallel_board: 'M6 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 4v6m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm12-8a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 4v2a4 4 0 0 1-4 4H8',
  voice_companion: 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4',
  knowledge_base: 'M4 6a2 2 0 0 1 2-2h4v16H6a2 2 0 0 1-2-2V6Zm9-2 4-1 4 15-4 1-4-15ZM6 8h4M6 16h4',
  canvas: 'M4 4h7v6H4zM14 14h6v6h-6zM11 7h6v7M4 14h5v6H4zM9 17h5',
  plugins: 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4',
  memory_cron: 'M20 12a8 8 0 1 1-8-8 8 8 0 0 1 8 8Zm-8-4v4l3 2',
  app_skills: 'M4 8h16v11H4zM4 8l2-5 14 2-1 3M9 3l2 5m4-4 2 4m-7 3 4 2.5-4 2.5z',
  pet_studio: 'M8 15c1.5-2 2.5-3 4-3s2.5 1 4 3c1.7 2.4.6 5-1.6 5-.9 0-1.7-.7-2.4-.7s-1.5.7-2.4.7c-2.2 0-3.3-2.6-1.6-5ZM5 8c1.3 0 2 1.5 2 2.4S6.4 12 5.7 12 4 11 4 10s.3-2 1-2Zm4-4c1 0 1.6 1 1.6 2.2S10 8 9.2 8 7.8 7 7.8 6 8.1 4 9 4Zm6 0c.9 0 1.2 1 1.2 2s-.6 2-1.4 2-1.4-.6-1.4-1.8S14 4 15 4Zm4 4c.7 0 1 1 1 2s-.9 2-1.7 2-1.3-.7-1.3-1.6S17.7 8 19 8Z',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm7.3 3c0-.4 0-.8-.1-1.2l1.4-1.4-1.4-2.4-1.9.4a7 7 0 0 0-2-1.1L14.7 4h-2.8l-.6 2.3a7 7 0 0 0-2 1.1l-2-.4L6 9.4l1.4 1.4a5.8 5.8 0 0 0 0 2.4L6 14.6 7.3 17l2-.4a7 7 0 0 0 2 1.1l.6 2.3h2.8l.6-2.3a7 7 0 0 0 2-1.1l1.9.4 1.4-2.4-1.4-1.4c.1-.4.1-.8.1-1.2Z',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  compose: 'M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6m-9 2 1-4L18 3l3 3-7 7-4 1Z',
  sidebar: 'M4 5h16v14H4zM9 5v14',
  pointer: 'M5 4l13 9-6 1-3 6L5 4Z',
  globe: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM4 12h16M12 4a15 15 0 0 1 0 16 15 15 0 0 1 0-16Z',
  panel: 'M4 5h16v14H4zM15 5v14',
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 1 1-6 0V6Zm-3 5v1a6 6 0 0 0 12 0v-1m-6 7v3m-3 0h6',
  send: 'M5 5l15 7-15 7 3-7-3-7Zm3 7h12',
  stop: 'M8 8h8v8H8z',
  copy: 'M9 9h11v11H9zM15 9V4H4v11h5',
  more: 'M5 12h.01m6.99 0h.01m6.99 0h.01',
  check: 'm5 12 4 4 10-10',
  alert: 'M12 5v8m0 4h.01',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  activity: 'M4 12h4l3-6 3 12 2-6h4',
  sun: 'M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  moon: 'M20.5 15a8.7 8.7 0 0 1-11.4-11 8.8 8.8 0 1 0 11.4 11Z',
  back: 'm15 6-6 6 6 6',
  forward: 'm9 6 6 6-6 6',
  refresh: 'M19 9a7 7 0 1 0 .4 5m-.4-9v4h-4',
  popup: 'M12 5H5v14h14v-7m-5-7h5v5m0-5-8 8',
  close: 'm6 6 12 12M18 6 6 18'
} as const;

export type WorkbenchIconName = keyof typeof icons;

export function WorkbenchIcon({ name }: { name: WorkbenchIconName }): ReactElement {
  return (
    <svg className="wb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  );
}
