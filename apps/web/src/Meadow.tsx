import { useState, type ReactNode } from 'react'

// Shared by the page illustration, navigation and floating assistant.
export function MeadowSymbols() {
  return <svg width="0" height="0" className="absolute" aria-hidden="true">
    <defs>
      <g id="zz-art-sprout" stroke="#224632" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round">
        <path fill="#8fce57" d="M-9 2Q-8-31-34-48L-22-49Q-11-42-5-31Q1-51-20-69L-13-72Q2-63 4-49Q19-67 19-88L28-87Q27-68 19-55Q35-64 55-62L55-53Q7-55 5 3Z"/>
        <path fill="#aee361" d="M-23-42Q-66-27-74-73Q-34-82-23-42Z"/>
        <path fill="#aee361" d="M7-19Q21-46 52-31Q41-6 7-19Z"/>
        <path fill="none" d="M-50-60Q-27-50-18-34M7-19Q18-25 30-25"/>
        <g fill="#b2e763"><circle cx="-20" cy="-72" r="10"/><circle cx="24" cy="-91" r="13"/><circle cx="59" cy="-58" r="10"/></g>
        <path stroke="#edffc2" strokeWidth="4" d="M18-93l3-3m-44 22 2-2m77 16 1-1"/>
      </g>
      <g id="zz-art-smile">
        <g fill="#ffb39a"><ellipse cx="-41" cy="3" rx="10" ry="6"/><ellipse cx="41" cy="3" rx="10" ry="6"/></g>
        <g className="zz-art-blink" fill="#203c2d"><ellipse cx="-28" cy="-5" rx="6" ry="8.5"/><ellipse cx="28" cy="-5" rx="6" ry="8.5"/></g>
        <path d="M-9 1Q-2 14 9 1" stroke="#203c2d" strokeWidth="4" fill="none" strokeLinecap="round"/>
      </g>
      <symbol id="zz-art-face" viewBox="-85 -102 170 190">
        <use href="#zz-art-sprout" transform="translate(0 -26) scale(.76)"/>
        <path d="M-68 24C-68-60 69-62 69 24C69 98-68 97-68 24Z" fill="#effbd4" stroke="#244732" strokeWidth="7"/>
        <use href="#zz-art-smile" transform="translate(0 21) scale(1.17)"/>
      </symbol>
      <g id="zz-art-bloom" stroke="#2e5633" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6">
        <path d="M0 0Q-7-19 2-28M-3-5Q-10-15-15-13Q-12-6-3-5M-3-9Q3-19 10-17Q5-9-3-9" fill="#7abb61"/>
        <path transform="translate(1 -28)" d="M-3-4Q-5-12 1-11Q6-10 4-4Q12-7 11-1Q11 4 5 3Q10 10 4 11Q-1 12-2 6Q-8 13-11 6Q-12 2-6 1Q-14-3-9-6Q-7-8-3-4Z" fill="#fffef9"/>
        <circle cx="1" cy="-28" r="3.9" fill="#ffda4f"/>
      </g>
      <g id="zz-art-little" fill="none" stroke="#539743" strokeWidth="2.8" strokeLinecap="round"><path d="m0 0-4-6M5-1l1-9M11 0l4-4"/></g>
      <symbol id="zz-art-field" viewBox="0 0 1440 112" preserveAspectRatio="none">
        <path fill="#cae99c" d="M0 27Q166-8 424 54Q635 73 839 36T1199 26Q1341 42 1440 6V112H0Z"/>
        <path fill="#aadb85" d="M0 38Q115 17 254 55T655 62Q834 10 1095 49Q1284 21 1440 36V112H0Z"/>
        <path fill="#b7e487" d="M0 65Q258 30 455 64Q730 94 907 59Q1134 2 1440 57V112H0Z"/>
        <use href="#zz-art-little" x="142" y="44"/><use href="#zz-art-little" x="577" y="77"/><use href="#zz-art-little" x="849" y="56"/><use href="#zz-art-little" x="1305" y="52"/><use href="#zz-art-little" x="352" y="70"/>
        <g fill="#fffdeb"><circle cx="108" cy="69" r="4"/><circle cx="119" cy="65" r="2"/><circle cx="527" cy="64" r="3"/><circle cx="465" cy="78" r="3"/><circle cx="1384" cy="60" r="4"/><circle cx="865" cy="62" r="3"/><circle cx="135" cy="62" r="2"/></g>
        <use href="#zz-art-bloom" transform="translate(65 78) rotate(-10) scale(1.08)"/><use href="#zz-art-bloom" transform="translate(90 80) rotate(12) scale(.7)"/>
        <use href="#zz-art-bloom" transform="translate(1343 70) rotate(11) scale(.89)"/><use href="#zz-art-bloom" transform="translate(761 82) rotate(-12) scale(.74)"/>
        <path d="M0 85C140 110 238 78 441 89S753 99 960 88S1230 110 1440 75V112H0Z" fill="#fffdf6"/>
      </symbol>
      <g id="zz-art-stack" stroke="#203d30" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <g transform="rotate(4)"><path d="M-47 0Q-55-10-47-21H41Q54-11 41 0Z" fill="#ffe077"/><path d="M-44-4Q-47-10-44-17H37Q44-10 37-4Z" strokeWidth="2" fill="#fff8dc"/><path d="M-42-10H9" stroke="#c4a869" strokeWidth="1.5"/></g>
        <g transform="translate(7 -25) rotate(-4)"><path d="M40 0H-38Q-50-9-39-19H40Z" fill="#87c7df"/><path d="M38-3H-33Q-40-10-33-16H38Z" fill="#fffde5" strokeWidth="2"/><path fill="#ff906a" d="M9-13H20V5L14 1L9 5Z" strokeWidth="2"/></g>
        <g transform="translate(-1 -48) rotate(3)"><path d="M-36 0H33Q43-8 33-17H-36Z" fill="#ff9678"/><path d="M-33-3H29Q35-9 29-14H-33Z" fill="#fff8dc" strokeWidth="2"/></g>
      </g>
      <g id="zz-art-star" fill="#ffdb57" stroke="#284632" strokeWidth="2.6" strokeLinejoin="round"><path d="M0-16Q1-2 12 0Q1 2 0 16Q-2 2-12 0Q-2-2 0-16Z"/></g>
    </defs>
  </svg>
}

export function MeadowFace() {
  return <svg className="meadow-face" aria-hidden="true"><use href="#zz-art-face"/></svg>
}

const stamps = {
  bili: { bg: '#ffe6e4', mark: <><path d="m26 21-6-8m18 8 6-8"/><rect x="11" y="21" width="42" height="31" rx="8" fill="#fa9eaa"/><rect x="17" y="27" width="30" height="18" rx="4" fill="#fff9e9"/><path d="m24 36 3-2m10 0 3 2M29 39q3 4 6 0"/></> },
  article: { bg: '#e0f1ff', mark: <><path d="M17 12H39L49 23V52H17Z" fill="#fffef5"/><path d="M39 12v12h10" fill="#92c8f4"/><path d="M24 25h7m-7 7h18m-18 7h18m-18 7h10"/><path d="M23 17H32" stroke="#70b8eb" strokeWidth="4"/></> },
  file: { bg: '#fff0c2', mark: <><path d="M10 47V17Q10 14 14 14H26L31 20H51V47Z" fill="#ffcd59"/><path d="M16 33V23H46V33Z" fill="white"/><path d="M10 48L14 28H55L51 49Z" fill="#ffda71"/><path d="M29 36H39"/></> },
  text: { bg: '#e6f0d6', mark: <><path d="M13 22Q13 15 21 15H44Q52 15 52 24V39Q52 45 44 45H30L20 53V45Q13 45 13 38Z" fill="#b2df84"/><path d="M23 30h.1M32 30h.1M41 30h.1" strokeWidth="4"/></> },
  video: { bg: '#e9e6fb', mark: <><circle cx="32" cy="32" r="20" fill="#c9b4f5"/><path d="M27 22V42L42 32Z" fill="#fffdf2"/></> },
}

export function SourceStamp({ kind }: { kind: keyof typeof stamps }) {
  const { bg, mark } = stamps[kind]
  return <svg className="meadow-stamp" viewBox="0 0 64 64" aria-hidden="true">
    <rect width="64" height="64" rx="19" fill={bg}/>
    <g transform="rotate(-6 32 32)" fill="none" stroke="var(--meadow-ink)" strokeWidth="2.35" strokeLinecap="round" strokeLinejoin="round">
      {mark}
    </g>
  </svg>
}

export function MeadowDrawing() {
  return <svg className="meadow-drawing" aria-hidden="true" viewBox="0 0 500 270">
    <g className="zz-art-side">
      <g transform="translate(417 92) rotate(18)" fill="#ace172" stroke="#244732" strokeLinejoin="round" strokeLinecap="round" strokeWidth="3">
        <path d="M-21 0Q-39-27 13-38Q19-2-21 0Z"/><path d="M-30 11L-1-24M-11-13L0-15" fill="none"/>
      </g>
      <g className="zz-art-drift" stroke="#40604f" strokeWidth="2.4" fill="#fffefa">
        <path d="M49 77C30 74 37 55 53 58C51 36 81 28 88 51C98 42 116 51 112 62C132 60 132 78 118 78Z"/>
      </g>
      <g transform="translate(118 134) rotate(-14)" strokeLinejoin="round" strokeLinecap="round">
        <path d="M-170-8C-133 18-97-35-78-10C-56 21-104 20-82-3Q-71-18-35-12" stroke="#436858" fill="none" strokeWidth="2.2" strokeDasharray="6 8"/><g className="zz-art-plane-in">
          <path d="M-32-17L44-30L-11 3L-27 9L-20-6Z" fill="#fffef8" stroke="#203d30" strokeWidth="2.8"/>
          <path d="M43-30L-20-6L-26 8L-9 1Z" fill="#adddf0" stroke="#203d30" strokeWidth="2.6"/>
          <path d="M43-30L-13-1L-2 20Z" fill="#fffdf4" stroke="#203d30" strokeWidth="2.8"/></g>
      </g>
    </g>
    <ellipse cx="264" cy="228" rx="160" ry="14" fill="#629f4a" opacity=".43"/>
    <use href="#zz-art-stack" transform="translate(139 224) scale(.86)"/>
    <use href="#zz-art-bloom" transform="translate(377 229) rotate(9) scale(1.18)"/>
    <use href="#zz-art-bloom" transform="translate(403 232) rotate(25) scale(.8)"/>
    <use href="#zz-art-little" transform="translate(350 235) scale(.8)"/><use href="#zz-art-little" x="73" y="225"/>
    <use href="#zz-art-star" transform="translate(357 124) scale(.8)"/><use href="#zz-art-star" transform="translate(172 83) scale(.72)"/>
    <g transform="translate(260 146)" strokeLinejoin="round" strokeLinecap="round">
      <g transform="translate(0 -49) rotate(-7) scale(.88)"><use className="zz-art-sprig" href="#zz-art-sprout"/></g>
      <path d="M-10-57C-85-54-94 42-58 68Q0 110 59 65C95 35 79-55 8-57" fill="#ebfad2" stroke="#224632" strokeWidth="4.5"/>
      <path d="M35-47Q81 8 35 59Q78 61 72 7Q66-34 35-47Z" fill="#d2edae"/>
      <path d="M-47-27Q-42-35-35-37M-55-14l2-4" stroke="#fff" strokeWidth="8" fill="none"/>
      <use href="#zz-art-smile" transform="translate(0 -4) scale(1.14)"/>
      <g stroke="#224632" strokeWidth="4">
        <path d="M-80 29L-8 43Q0 41 8 43L80 29L72 83L9 92Q0 99-9 92L-72 83Z" fill="#ffbd56"/>
        <path d="M0 43Q-28 23-71 22L-65 75Q-27 75 0 88Q28 75 65 75L71 22Q27 24 0 43Z" fill="#fffef1" strokeWidth="3"/>
        <path d="M0 45V87" strokeWidth="3"/>
        <path d="M-51 44L-19 53M-49 54L-22 61M17 54L50 44M17 64L40 57" stroke="#bcc8a5" strokeWidth="3"/>
        <g className="zz-art-turn-page" opacity="0"><path d="M0 43Q27 24 71 22L65 75Q27 75 0 88Z" fill="#fffef1" strokeWidth="2.5"/><path d="M17 54L50 44M17 64L40 57" stroke="#bcc8a5" strokeWidth="3"/></g>
        <path d="M-71 39C-99 26-101 66-77 63Q-58 58-71 39ZM71 39C99 26 101 66 77 63Q58 58 71 39Z" fill="#e8f7d2"/>
        <path d="M-54 76L-42 78L-44 98L-49 91L-56 96Z" fill="#ff8766" strokeWidth="2.6"/>
      </g>
    </g>
  </svg>
}

export function MeadowField() {
  return <svg className="meadow-field" viewBox="0 0 1440 112" preserveAspectRatio="none" aria-hidden="true"><use href="#zz-art-field"/></svg>
}

interface HeroProps {
  variant: 'sources' | 'wiki' | 'home' | 'read' | 'settings' | 'search' | 'map'
  title: ReactNode
  meta?: ReactNode
  actions?: ReactNode
  children?: ReactNode
}

export function MeadowHero({ variant, title, meta, actions, children }: HeroProps) {
  const [turn, setTurn] = useState(0)
  const reading = variant === 'read'
  return <header className={`meadow-hero meadow-${variant}`}>
    <MeadowField/>
    <div className="meadow-wrap meadow-stage">
      {reading && actions && <div className="meadow-actions">{actions}</div>}
      <div className="meadow-intro">
        {meta && <div className="meadow-meta">{meta}</div>}
        <h1>{title}{!reading && <svg className="meadow-flare" viewBox="0 0 44 41" aria-hidden="true">
          <path d="M7 17L13 3M19 24L34 12M25 35L40 32" fill="none" stroke="#eea421" strokeWidth="5" strokeLinecap="round"/>
        </svg>}</h1>
      </div>
      {!reading && actions && <div className="meadow-actions">{actions}</div>}
      {children && <div className="meadow-slot">{children}</div>}
      <button type="button" className="meadow-art" aria-label="让知枝翻一页" onClick={() => setTurn(value => value + 1)}>
        <MeadowDrawing key={turn}/>
      </button>
    </div>
  </header>
}
