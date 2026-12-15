import { useTranslation } from 'react-i18next';

export type ImageQualityFilterValue = 'all' | 'low' | 'high';

export function ImageQualityFilter({ value, onChange }: { value: ImageQualityFilterValue; onChange: (value: ImageQualityFilterValue) => void }) {
    const { t } = useTranslation();
    return <label className="tv-files-quality-filter">
        <span>{t('files.quality.label')}</span>
        <select value={value} onChange={event => onChange(event.target.value as ImageQualityFilterValue)} aria-label={t('files.quality.label')}>
            <option value="all">{t('files.quality.all')}</option>
            <option value="high">{t('files.quality.high')}</option>
            <option value="low">{t('files.quality.low')}</option>
        </select>
    </label>;
}
