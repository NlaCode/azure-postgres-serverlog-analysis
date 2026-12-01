import SpotlightCard from './SpotlightCard/SpotlightCard.jsx';
import CountUp from './CountUp.jsx';
import Icon from './Icon.jsx';

// tone: blue | red | orange | purple | teal | green
export default function Kpi({ label, value, sub, icon, tone = 'blue', decimals = 0, text }) {
  return (
    <SpotlightCard className="kpi" data-tone={tone}>
      <div className="kpi__top">
        <span className="kpi__label">{label}</span>
        {icon && <span className="kpi__icon"><Icon icon={icon} size={18} /></span>}
      </div>
      <div className="kpi__value">{text !== undefined ? text : <CountUp value={value} decimals={decimals} />}</div>
      {sub && <div className="kpi__sub">{sub}</div>}
    </SpotlightCard>
  );
}
