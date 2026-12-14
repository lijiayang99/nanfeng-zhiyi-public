// The two cats sit behind the folded front of the boat. The illustration is decorative.
export function WishVoyage() {
  return <svg className="wish-voyage" viewBox="0 0 168 112" aria-hidden="true" fill="none">
    <circle cx="100" cy="57" r="43" fill="var(--wish-sun)"/>
    <g stroke="var(--paper)" strokeWidth="3" strokeLinecap="round">
      <path d="M46 34h32m-20-5h10m61 12h29m-21 5h13"/>
    </g>
    <path d="M14 86q13-6 26 0t26 0t26 0t26 0t26 0t26 0v26H14" fill="var(--wish-lake)" />
    <g stroke="var(--paper)" strokeLinecap="round" strokeWidth="2">
      <path d="M32 94h20m65 1h37m-93 6h53m15 5h9"/>
    </g>
    <path fill="#e16c59" d="M101 35c-14-7-8-16-2-11 5-8 14-2 2 11Z"/>
    <path d="m40 63 39-15 64 16-47 14Z" fill="#b65245"/>
    <g transform="rotate(7 80 60)">
      <path d="M60 71Q54 60 61 50L63 37l11 7q6-2 12 0l10-7 1 15q4 9-2 19Z" fill="#fff9e9" stroke="#c77d59" strokeWidth="1.6"/>
      <path d="m65 41 5 5-6 2Zm28 0-4 5 5 2Z" fill="#f3b398"/>
      <path d="M68 55q3-5 6 0m9 0q3-5 6 0m-13 3q3 5 6 0" stroke="#694330" strokeWidth="1.6" strokeLinecap="round"/>
      <path d="M66 59h4m17 0h4" stroke="#f8b6a3" strokeWidth="3.5" strokeLinecap="round"/>
    </g>
    <g transform="rotate(-8 114 60)">
      <path d="M96 73q-7-10 0-20l1-12 10 6h11l10-6 1 13q6 8-1 19Z" fill="#f5ae60" stroke="#b3673f" strokeWidth="1.6"/>
      <path d="m106 48 2 5m4-5v5m6-5-2 5" stroke="#c57337" strokeWidth="2" strokeLinecap="round"/>
      <path d="M101 56q3 4 6 0m10 0q3 4 6 0m-14 5q3 4 6 0" stroke="#694330" strokeWidth="1.6" strokeLinecap="round"/>
      <path d="M99 61h4m17 0h4" stroke="#ec8960" strokeWidth="3" strokeLinecap="round"/>
    </g>
    <path d="m39 62 57 11 47-10-23 27H66Z" fill="#e97663"/>
    <path d="m39 62 57 11-30 17Z" fill="#ffa28b"/>
    <path d="m96 73 47-10-23 27Z" fill="#cf5b4e"/>
    <path d="M39 62 96 73l47-10" stroke="#ffdbb8" strokeWidth="2"/>
    <path d="M69 64q-3 7 4 7t5-5m34 1q-2 6 5 5t4-7" fill="#fffae7" stroke="#c77d59" strokeWidth="1.3"/>
  </svg>;
}
