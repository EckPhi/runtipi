import clsx from 'clsx';
import { useDateFormat } from '@/components/date-format/date-format';
import { useTranslation } from 'react-i18next';
import { type WidgetData, formatWidgetValue, kindLabel } from '../../helpers/widget-helpers';
import { WidgetMessage } from './widget-card';

type Props = { data: Extract<WidgetData, { type: 'list' }> };
type Row = Props['data']['rows'][number];

const STATUS_CLASS: Record<NonNullable<Row['status']>, string> = {
  ok: 'status-green',
  error: 'status-red',
  none: 'status-secondary',
  // Not a known problem, only a status the dashboard cannot tell: drawn neutral, unlike the colours above.
  unknown: 'status-azure',
};

const StatusDot = ({ status }: { status: NonNullable<Row['status']> }) => {
  const { t } = useTranslation();
  const label = t(`DASHBOARD_WIDGET_STATUS_${status.toUpperCase()}`);

  return (
    <span className={clsx('status-dot flex-shrink-0', STATUS_CLASS[status])} title={label}>
      <span className="visually-hidden">{label}</span>
    </span>
  );
};

export const ListWidget = ({ data }: Props) => {
  const { t, i18n } = useTranslation();
  // Errors raised as a TranslatableError arrive as a key and its parameters. Others are plain text.
  const errorText = (row: Row) => (row.error && row.errorParams && i18n.exists(row.error) ? t(row.error, row.errorParams) : (row.error ?? undefined));
  const formatDate = useDateFormat();

  if (data.rows.length === 0) {
    return <WidgetMessage>{t('DASHBOARD_WIDGET_EMPTY')}</WidgetMessage>;
  }

  return (
    <>
      <div className="table-responsive">
        <table className="table table-sm table-vcenter card-table mb-0">
          <thead>
            <tr>
              <th>{t('DASHBOARD_WIDGET_APP_COLUMN')}</th>
              {data.columns.map((column) => (
                <th key={column} className="text-end text-nowrap">
                  {kindLabel(t, column)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.urn} data-testid="widget-list-row">
                <td className="w-50">
                  <div className="d-flex align-items-center gap-2" style={{ minWidth: 0 }}>
                    {row.status && <StatusDot status={row.status} />}
                    <span className="text-truncate">{row.name}</span>
                  </div>
                  {row.error && (
                    <div className="small text-danger text-truncate" title={errorText(row)}>
                      {errorText(row)}
                    </div>
                  )}
                  {row.share !== null && (
                    <div className="progress progress-sm mt-1" aria-hidden="true">
                      <div className="progress-bar bg-primary" style={{ width: `${row.share}%` }} />
                    </div>
                  )}
                </td>
                {data.columns.map((column) => {
                  const value = row.values.find((entry) => entry.kind === column) ?? { kind: column, value: null };
                  const title = column === 'last_backup' && value.value ? formatDate(new Date(value.value)) : undefined;

                  return (
                    <td key={column} className="text-end text-nowrap text-muted" title={title}>
                      {formatWidgetValue(t, i18n.language, value)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.hiddenRows > 0 && <div className="small text-muted mt-2">{t('DASHBOARD_WIDGET_MORE_ROWS', { count: data.hiddenRows })}</div>}
    </>
  );
};
