// Figma 165:561. All eight layers use the 541.935 × 880 standing figure as their coordinate space.
const layers = [
  ['shadow.svg', 59.35, 817.1, 423.226, 56.774],
  ['body.png', 0, 358.71, 541.935, 499.355],
  ['crown.png', 24.52, 0, 518.71, 437.419],
  ['left-blush.svg', 112.26, 561.29, 65.806, 45.161],
  ['right-blush.svg', 362.58, 561.29, 67.097, 45.161],
  ['left-eye.svg', 150.97, 496.77, 60.645, 73.548],
  ['right-eye.svg', 329.03, 496.77, 60.645, 73.548],
  ['smile.svg', 225.81, 552.25, 90.323, 40],
] as const

export function Mascot() {
  return <span className="zz-mascot" style={{ display: 'block', position: 'relative', width: '100%', aspectRatio: '541.935 / 880' }} aria-hidden="true">
    {layers.map(([file, x, y, width, height]) => <img className={file.includes('eye') ? 'zz-eye' : file === 'crown.png' ? 'zz-crown' : undefined} key={file} alt="" draggable={false} src={`/brand/${file}`} style={{
      position: 'absolute', left: x / 541.935 * 100 + '%', top: y / 880 * 100 + '%',
      width: width / 541.935 * 100 + '%', height: height / 880 * 100 + '%',
    }}/>)}
  </span>
}
