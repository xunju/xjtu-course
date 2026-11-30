export function reviewCellLabel(cell) {
  const index = Number(cell?.i);
  const from = Number(cell?.from);
  const to = Number(cell?.to);
  const frame = Number(cell?.frame);
  const sharp = Number(cell?.sharp);
  const time = Number.isFinite(from) && Number.isFinite(to) ? `${from.toFixed(2)}–${to.toFixed(2)} 秒` : '时间未知';
  const frameText = Number.isFinite(frame) ? `代表帧 ${frame.toFixed(2)} 秒` : '代表帧未知';
  const sharpText = Number.isFinite(sharp) ? `清晰度 ${sharp.toFixed(1)}` : '';
  return [`第 ${Number.isFinite(index) ? index + 1 : '?'} 格`, time, frameText, sharpText].filter(Boolean).join(' · ');
}
