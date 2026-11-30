const W = 640;
const H = 250;
const PAD = { left: 46, right: 18, top: 26, bottom: 48 };
const INK = '#0B1324';
const GREEN = '#1F9D6B';
const YELLOW = '#FFD84D';
const LINE = '#DCE4DA';
const MUTED = '#5B6474';
const COLORS = ['#1F9D6B', '#FFD84D', '#0B1324', '#5B6474', '#88CFAE', '#E8B93A'];

const truncate = (value, size) => {
  const label = String(value);
  return label.length > size ? `${label.slice(0, size - 1)}…` : label;
};

function Frame({ children, title }) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={title}>
      <rect width={W} height={H} fill="#FFFFFF" />
      <text x={PAD.left} y={16} fill={MUTED} fontSize="10" fontWeight="700" letterSpacing="1.2">
        {truncate(title, 48).toUpperCase()}
      </text>
      {children}
    </svg>
  );
}

function BarChart({ labels, values, colors, title }) {
  const max = Math.max(1, ...values);
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const slot = innerW / Math.max(labels.length, 1);
  const barWidth = Math.max(6, Math.min(44, slot * 0.62));

  return (
    <Frame title={title}>
      <line x1={PAD.left} y1={PAD.top} x2={PAD.left} y2={H - PAD.bottom} stroke={LINE} strokeWidth="2" />
      <line x1={PAD.left} y1={H - PAD.bottom} x2={W - PAD.right} y2={H - PAD.bottom} stroke={INK} strokeWidth="2" />
      {labels.map((label, index) => {
        const height = (values[index] / max) * innerH;
        const x = PAD.left + index * slot + (slot - barWidth) / 2;
        return (
          <g key={`${label}-${index}`}>
            <rect
              x={x}
              y={H - PAD.bottom - height}
              width={barWidth}
              height={Math.max(1, height)}
              fill={colors?.[index] || (index === 0 ? GREEN : YELLOW)}
              stroke={INK}
              strokeWidth="2"
            />
            <text x={x + barWidth / 2} y={H - PAD.bottom + 16} textAnchor="middle" fill={MUTED} fontSize="9">
              {truncate(label, 10)}
            </text>
            <text x={x + barWidth / 2} y={H - PAD.bottom - height - 5} textAnchor="middle" fill={INK} fontSize="9" fontWeight="700">
              {values[index]}
            </text>
          </g>
        );
      })}
    </Frame>
  );
}

function LineChart({ points, title }) {
  const values = points.map((point) => point.value);
  const max = Math.max(...values, 1);
  const min = Math.min(0, ...values);
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const xFor = (index) => PAD.left + (innerW * index) / Math.max(points.length - 1, 1);
  const yFor = (value) => H - PAD.bottom - ((value - min) / (max - min || 1)) * innerH;
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${xFor(index)},${yFor(point.value)}`).join(' ');

  return (
    <Frame title={title}>
      <line x1={PAD.left} y1={PAD.top} x2={PAD.left} y2={H - PAD.bottom} stroke={LINE} strokeWidth="2" />
      <line x1={PAD.left} y1={H - PAD.bottom} x2={W - PAD.right} y2={H - PAD.bottom} stroke={INK} strokeWidth="2" />
      {[0, 0.5, 1].map((ratio) => (
        <g key={ratio}>
          <line
            x1={PAD.left}
            y1={H - PAD.bottom - innerH * ratio}
            x2={W - PAD.right}
            y2={H - PAD.bottom - innerH * ratio}
            stroke={LINE}
            strokeWidth="1"
          />
          <text x={PAD.left - 7} y={H - PAD.bottom - innerH * ratio + 3} textAnchor="end" fill={MUTED} fontSize="9">
            {Math.round(min + (max - min) * ratio)}
          </text>
        </g>
      ))}
      <path d={path} fill="none" stroke={GREEN} strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
      {points.map((point, index) => (
        <circle key={`${point.label}-${index}`} cx={xFor(index)} cy={yFor(point.value)} r="4" fill={YELLOW} stroke={INK} strokeWidth="2" />
      ))}
      <text x={PAD.left} y={H - PAD.bottom + 17} fill={MUTED} fontSize="9">
        first row
      </text>
      <text x={W - PAD.right} y={H - PAD.bottom + 17} textAnchor="end" fill={MUTED} fontSize="9">
        last row
      </text>
    </Frame>
  );
}

function PieChart({ labels, values, title }) {
  const total = values.reduce((sum, value) => sum + value, 0) || 1;
  const radius = 82;
  const centerX = 190;
  const centerY = H / 2 + 4;
  let angle = -Math.PI / 2;
  const segments = values.map((value, index) => {
    const next = angle + (value / total) * Math.PI * 2;
    const x1 = centerX + radius * Math.cos(angle);
    const y1 = centerY + radius * Math.sin(angle);
    const x2 = centerX + radius * Math.cos(next);
    const y2 = centerY + radius * Math.sin(next);
    const large = next - angle > Math.PI ? 1 : 0;
    angle = next;
    return `M ${centerX} ${centerY} L ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} Z`;
  });

  return (
    <div>
      <Frame title={title}>
        <circle cx={centerX} cy={centerY} r={radius} fill="none" stroke={INK} strokeWidth="2" />
        {segments.map((path, index) => (
          <path key={`${labels[index]}-${index}`} d={path} fill={COLORS[index % COLORS.length]} stroke={INK} strokeWidth="2" />
        ))}
      </Frame>
      <div className="mt-3 grid grid-cols-2 gap-2 border-t-2 border-line pt-3 sm:grid-cols-3">
        {labels.map((label, index) => (
          <div key={`${label}-${index}`} className="flex items-center gap-2 text-[10px] text-muted">
            <span className="h-3 w-3 shrink-0 border-2 border-ink" style={{ backgroundColor: COLORS[index % COLORS.length] }} />
            <span className="truncate">{label}</span>
            <span className="ml-auto font-bold text-ink">{values[index]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ScatterChart({ points, xLabel, yLabel, title }) {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMin = Math.min(0, ...ys);
  const yMax = Math.max(...ys);
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const xFor = (value) => PAD.left + ((value - xMin) / (xMax - xMin || 1)) * innerW;
  const yFor = (value) => H - PAD.bottom - ((value - yMin) / (yMax - yMin || 1)) * innerH;

  return (
    <Frame title={title}>
      <line x1={PAD.left} y1={PAD.top} x2={PAD.left} y2={H - PAD.bottom} stroke={INK} strokeWidth="2" />
      <line x1={PAD.left} y1={H - PAD.bottom} x2={W - PAD.right} y2={H - PAD.bottom} stroke={INK} strokeWidth="2" />
      {points.map((point, index) => (
        <circle key={`${point.x}-${point.y}-${index}`} cx={xFor(point.x)} cy={yFor(point.y)} r="5" fill={GREEN} stroke={INK} strokeWidth="2" />
      ))}
      <text x={PAD.left} y={H - PAD.bottom + 17} fill={MUTED} fontSize="9">
        {truncate(xLabel, 18)}
      </text>
      <text x={W - PAD.right} y={PAD.top + 2} textAnchor="end" fill={MUTED} fontSize="9">
        {truncate(yLabel, 18)}
      </text>
    </Frame>
  );
}

export default function Chart({ spec }) {
  if (!spec) {
    return <div className="border-2 border-line bg-white p-6 text-center text-[11px] text-muted">Choose a column to build a chart.</div>;
  }

  if (spec.type === 'pie') {
    return <PieChart labels={spec.labels} values={spec.values} title={`${spec.label} by count`} />;
  }
  if (spec.type === 'line') {
    if (!spec.points?.length) return <div className="border-2 border-line bg-white p-6 text-center text-[11px] text-muted">No numeric values in that column.</div>;
    return <LineChart points={spec.points} title={`${spec.label} over rows`} />;
  }
  if (spec.type === 'histogram') {
    if (!spec.values?.length) return <div className="border-2 border-line bg-white p-6 text-center text-[11px] text-muted">No numeric values in that column.</div>;
    return <BarChart labels={spec.labels} values={spec.values} colors={spec.values.map(() => GREEN)} title={`${spec.label} distribution`} />;
  }
  if (spec.type === 'scatter') {
    if (!spec.points?.length) return <div className="border-2 border-line bg-white p-6 text-center text-[11px] text-muted">Pick two numeric columns with values.</div>;
    return <ScatterChart points={spec.points} xLabel={spec.xLabel} yLabel={spec.yLabel} title={`${spec.yLabel} vs ${spec.xLabel}`} />;
  }
  if (!spec.values?.length) return <div className="border-2 border-line bg-white p-6 text-center text-[11px] text-muted">No values in that column.</div>;
  return <BarChart labels={spec.labels} values={spec.values} colors={spec.colors} title={`${spec.label} by count`} />;
}
