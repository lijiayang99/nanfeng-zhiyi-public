const icons = {
  voice: <><path d="M9.3 9a4.2 4.2 0 0 1 0 6m3-8.7a8.1 8.1 0 0 1 0 11.4m3-14A11.8 11.8 0 0 1 15.3 20"/><circle cx="6" cy="12" r=".6" fill="currentColor"/></>,
  newline: <path d="M20 5v7a2 2 0 0 1-2 2H4m5-5-5 5 5 5"/>,
  smile: <><circle cx="12" cy="12" r="8.4"/><path d="M8.7 13.5a3.8 3.8 0 0 0 6.6 0M9.2 9.8h.1m5.4 0h.1"/></>,
  plus: <path d="M12 5v14M5 12h14"/>,
  send: <><path d="m20.6 4.5-7 15.3a.5.5 0 0 1-.9 0l-2.6-6-6-2.6a.5.5 0 0 1 0-.9L19.9 4a.5.5 0 0 1 .7.5Z"/><path d="m10.1 13.8 5.6-5.5"/></>,
  close: <path d="m6.5 6.5 11 11m0-11-11 11"/>,
  stop: <rect x="7" y="7" width="10" height="10" rx="2.1" fill="currentColor" stroke="none"/>,
  photo: <><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.4" cy="9" r="1.35"/><path d="m4 17 4-3.4 3.2 2.6 4.6-5L21 16"/></>,
  paste: <><rect x="8" y="3" width="8" height="4" rx="1.6"/><path d="M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 12h8m-8 4h5"/></>,
  camera: <><path d="M5 6.7h2.8L9.2 4h5.6l1.4 2.7H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8.7a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="3.4"/></>,
  phone: <path d="m7.5 3.9 3.1 3.8-1.7 2.4a12.4 12.4 0 0 0 5 5l2.4-1.7 3.8 3.1c.6.5.7 1.4.2 2.1l-1 1.3c-.5.6-1.3 1-2.1.9A17.9 17.9 0 0 1 3.2 6.8c-.1-.8.3-1.6.9-2.1l1.4-1c.6-.5 1.5-.4 2 .2Z"/>,
  video: <><rect x="3" y="6" width="12" height="12" rx="3"/><path d="m15 10 4.5-2.8a1 1 0 0 1 1.5.9v7.8a1 1 0 0 1-1.5.9L15 14"/></>,
  film: <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3Z"/></>,
  reply: <path d="m9 5-5 5 5 5m-5-5h8a6 6 0 0 1 6 6v3"/>,
  person: <><circle cx="12" cy="8" r="3.1"/><path d="M5.5 19v-.8a3.7 3.7 0 0 1 3.7-3.7h5.6a3.7 3.7 0 0 1 3.7 3.7v.8"/></>,
} as const;

export function ComposerIcon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}
