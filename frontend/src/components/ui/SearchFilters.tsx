import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './Button';
import { ChevronDown, Filter, Search, X } from './icons';
import './SearchFilters.css';

interface SearchFiltersProps {
    query: string;
    onSearch: (value: string) => void;
    onClear: () => void;
    searchLabel: string;
    placeholder: string;
    filterLabel: string;
    activeFilters: string[];
    children: ReactNode;
    testId?: string;
}

export function SearchFilters({ query, onSearch, onClear, searchLabel, placeholder, filterLabel, activeFilters, children, testId }: SearchFiltersProps) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const filtersId = useId();
    const active = activeFilters.length > 0;
    return <>
        <div data-testid={testId} className="tv-files-search-row min-w-0">
            <label className="tv-files-search">
                <Search aria-hidden="true" />
                <input type="search" className="tv-field" placeholder={placeholder} aria-label={searchLabel}
                    value={query} onChange={event => onSearch(event.target.value)} />
            </label>
            <Button type="button" variant="outline" className="tv-files-filter-toggle" data-active={active}
                aria-expanded={open} aria-controls={filtersId} onClick={() => setOpen(previous => !previous)}>
                <Filter aria-hidden="true" /><span>{filterLabel}</span>
                {active && <span className="tv-files-filter-count">{activeFilters.length}</span>}
                <ChevronDown className={open ? 'is-open' : ''} aria-hidden="true" />
            </Button>
        </div>
        <div id={filtersId} className="tv-files-filter-options" hidden={!open}>{children}</div>
        {(active || query) && <div className="tv-files-filter-summary">
            <div>
                {activeFilters.map((label, index) => <span className="tv-badge" key={`${index}-${label}`}>{label}</span>)}
                {query && <span className="tv-files-query" title={query}>{query}</span>}
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={onClear}><X aria-hidden="true" />{t('files.clearFilters')}</Button>
        </div>}
    </>;
}
