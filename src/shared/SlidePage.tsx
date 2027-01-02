import type { SlideChart, SlideContent } from './presentation';
import { chartColors, chartDomain, chartValue, labelBelow, pieColors } from './slideSeries';

function shortLabel(label: string, limit: number) {
  const chars = Array.from(label);
  return chars.length <= limit ? label : chars.slice(0, limit - 1).join('') + '…';
}

function Pie({ chart }: { chart: SlideChart }) {
  const sum = chart.values.reduce((a, b) => a + b, 0);
  return (
    <>
      {chart.values.map((v, i) => {
        const start = chart.values.slice(0, i).reduce((a, b) => a + b, 0) / sum;
        const fraction = v / sum;
        const y = 223 + (i - (chart.labels.length - 1) / 2) * 47;
        const fill = '#' + pieColors[i];
        return (
          <g key={i}>
            {fraction > 0 && (
              <circle
                cx={211}
                cy={223}
                r={90}
                strokeWidth={180}
                stroke={fill}
                fill="none"
                pathLength={1}
                strokeDasharray={fraction + ' ' + (1 - fraction)}
                strokeDashoffset={-start}
                transform="rotate(-90 211 223)"
              />
            )}
            <rect x={442} y={y - 15} width={15} height={15} rx={2} fill={fill} />
            <text x={474} y={y}>
              {shortLabel(chart.labels[i], 9)}
            </text>
            <text x={804} y={y} textAnchor="end" fontWeight={700}>
              {chartValue(v, chart.format)}
            </text>
          </g>
        );
      })}
    </>
  );
}

function Plot({ chart }: { chart: SlideChart }) {
  const { min, max } = chartDomain(chart);
  const line = chart.kind === 'line';
  const step = 720 / chart.values.length;
  const x = (i: number) => 48 + step * (i + 0.5);
  const y = (n: number) => 34 + (326 * (max - n)) / (max - min);
  const zero = y(0);
  const primary = chart.primary ?? '#' + chartColors[0];
  return (
    <>
      {[0, 1, 2, 3, 4].map((i) => (
        <line key={i} x1={22} x2={795} y1={34 + i * 81.5} y2={34 + i * 81.5} stroke="#DFE8ED" />
      ))}
      <line x1={22} x2={795} y1={zero} y2={zero} strokeWidth={2} stroke="#8FA8B4" />
      {line && (
        <polyline
          stroke={primary}
          strokeWidth={4}
          fill="none"
          points={chart.values.map((v, i) => x(i) + ',' + y(v)).join(' ')}
        />
      )}
      {chart.values.map((v, i) => {
        const value = chartValue(v, chart.format);
        const name = chart.labels[i];
        const width = Math.min(82, step * 0.55);
        const size = Math.min(22, (step * 1.55) / value.length);
        return (
          <g key={i} textAnchor="middle">
            <title>{name + ' ' + value}</title>
            {line ? (
              <circle cx={x(i)} cy={y(v)} r={6} fill={primary} stroke="white" strokeWidth={2} />
            ) : (
              <rect
                x={x(i) - width / 2}
                y={Math.min(y(v), zero)}
                width={width}
                height={Math.abs(zero - y(v))}
                fill={v < 0 ? '#365CAD' : primary}
              />
            )}
            <text
              x={x(i)}
              y={y(v) + ((line ? labelBelow(chart.values, i) : v < 0) ? 27 : -15)}
              fontWeight={700}
              fontSize={size}
            >
              {value}
            </text>
            <text x={x(i)} y={414} fontSize={19}>
              {shortLabel(name, Math.floor(step / 20))}
            </text>
          </g>
        );
      })}
    </>
  );
}

/** Render validated chart data using local geometry only, never embedded markup or links. */
function SlideChartPreview({ chart }: { chart: SlideChart }) {
  const type = { column: '柱状图', line: '折线图', pie: '饼图' }[chart.kind];
  const description = chart.labels
    .map((label, i) => label + ' ' + chartValue(chart.values[i], chart.format))
    .join('，');
  return (
    <svg
      role="img"
      aria-label={chart.name + ' ' + type + '，' + description}
      className="slide-chart"
      viewBox="0 0 816 446"
      fill="#1B3548"
      fontSize={21}
      style={{
        zIndex: chart.beforeBlock === undefined ? undefined : chart.beforeBlock * 2 + 1,
        left: chart.x * 100 + '%',
        top: chart.y * 100 + '%',
        width: chart.width * 100 + '%',
        height: chart.height * 100 + '%'
      }}
    >
      {chart.kind === 'pie' ? <Pie chart={chart} /> : <Plot chart={chart} />}
    </svg>
  );
}

/** The visible slide only. Presenter notes belong to the private preview pane. */
export function SlidePage({ aspect, slide }: { aspect: number; slide: SlideContent }) {
  return (
    <div className="slide-canvas" style={{ aspectRatio: aspect, backgroundColor: slide.background }}>
      {slide.chart && <SlideChartPreview chart={slide.chart} />}
      {slide.blocks.map((block, i) => (
        <span
          key={i}
          aria-hidden={!block.text && !block.picture?.alt}
          style={{
            zIndex: slide.chart?.beforeBlock === undefined ? undefined : (i + 1) * 2,
            left: block.x * 100 + '%',
            top: block.y * 100 + '%',
            width: block.width * 100 + '%',
            height: block.height * 100 + '%',
            color: block.color,
            backgroundColor: block.background,
            borderRadius:
              block.geometry === 'ellipse' ? '50%' : block.geometry === 'roundRect' ? '1cqw' : undefined,
            overflow: block.picture || block.clipText ? 'hidden' : undefined,
            transform: block.rotation ? 'rotate(' + block.rotation + 'deg)' : undefined,
            padding: block.padding?.map((inset) => inset * 100 + 'cqw').join(' '),
            boxSizing: block.padding ? 'border-box' : undefined,
            boxShadow: block.border
              ? 'inset 0 0 0 ' + block.border.width * 100 + 'cqw ' + block.border.color
              : undefined,
            fontStyle: block.italic ? 'italic' : undefined,
            clipPath:
              block.geometry === 'chevron'
                ? 'polygon(0 0,50% 0,100% 50%,50% 100%,0 100%,50% 50%)'
                : undefined,
            fontWeight: block.bold ? 700 : 400,
            fontSize: block.size * 100 + 'cqw',
            textAlign: block.align,
            justifyContent: block.vertical
          }}
        >
          {block.picture ? (
            <img
              src={block.picture.url}
              alt={block.picture.alt}
              draggable={false}
              style={{
                position: 'absolute',
                left: (block.picture.crop?.x ?? 0) * 100 + '%',
                top: (block.picture.crop?.y ?? 0) * 100 + '%',
                width: (block.picture.crop?.width ?? 1) * 100 + '%',
                height: (block.picture.crop?.height ?? 1) * 100 + '%'
              }}
            />
          ) : (
            block.text
          )}
        </span>
      ))}
    </div>
  );
}
