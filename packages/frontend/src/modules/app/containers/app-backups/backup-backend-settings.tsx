import { configureBackupMutation, getBackupSettingsOptions } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select';
import { PluginSettingsForm } from '@/modules/plugins/components/plugin-settings-form/plugin-settings-form';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';

export const BackupBackendSettings = ({ appUrn, disabled, onChanged }: { appUrn: string; disabled: boolean; onChanged: () => void }) => {
  const { t } = useTranslation();
  const client = useQueryClient();
  const formId = useId();
  const { data, error } = useQuery(getBackupSettingsOptions({ path: { urn: appUrn } }));
  const [draft, setDraft] = useState('inherit');
  useEffect(() => {
    if (data) setDraft(data.override);
  }, [data]);
  const save = useMutation({
    ...configureBackupMutation(),
    onSuccess: async () => {
      await client.invalidateQueries({
        predicate: ({ queryKey }) => ['getBackupSettings', 'getAppBackups'].includes((queryKey[0] as { _id?: string })?._id ?? ''),
      });
      toast.success(t('BACKUP_BACKEND_SAVED'));
      onChanged();
    },
    onError: () => toast.error(t('BACKUP_BACKEND_SAVE_ERROR')),
  });
  if (error)
    return (
      <p role="alert" className="text-danger">
        {t('BACKUP_BACKEND_SETTINGS_ERROR')}
      </p>
    );
  if (!data) return null;
  const activeId = draft === 'inherit' ? data.global : draft;
  const backend = data.available.find(({ id }) => id === activeId);
  const fields = backend?.fields ?? [];
  const saveConfig = (config: Record<string, string | number | boolean>) =>
    save.mutate({ path: { urn: appUrn }, body: { backendId: draft, config } });
  return (
    <div className="card-body border-bottom">
      <Select value={draft} onValueChange={setDraft} disabled={disabled || save.isPending}>
        <SelectTrigger name="backupBackend" label={t('BACKUP_BACKEND_LABEL')} className="mb-2">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">
            {t('BACKUP_BACKEND_INHERIT', { name: data.available.find(({ id }) => id === data.global)?.name ?? data.global })}
          </SelectItem>
          {data.available.map((entry) => (
            <SelectItem key={entry.id} value={entry.id}>
              {entry.name}
            </SelectItem>
          ))}
          {draft !== 'inherit' && !backend && <SelectItem value={draft}>{draft}</SelectItem>}
        </SelectContent>
      </Select>
      {!backend && (
        <p role="alert" className="text-danger">
          {t('BACKUP_BACKEND_UNAVAILABLE', { name: activeId })}
        </p>
      )}
      <p className="text-muted mb-2">{t('BACKUP_BACKEND_HELP')}</p>
      <PluginSettingsForm
        key={`${activeId}:${draft}`}
        formId={formId}
        fields={fields}
        initialValues={data.plugins[activeId]}
        loading={disabled || save.isPending}
        onSubmit={saveConfig}
      />
      <Button type="submit" form={formId} disabled={disabled || save.isPending || !backend} loading={save.isPending}>
        {t('BACKUP_BACKEND_SAVE')}
      </Button>
    </div>
  );
};
