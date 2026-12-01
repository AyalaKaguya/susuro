'use client';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SwitchField } from '@/components/ConfigFields';
import { DirectoryPicker } from '@/components/firewall/DirectoryPicker';
import { asArr, asBool, asObj, type PlainRecord } from '@/lib/use-config-editor';

export function AdmissionConfigCard({
  draft,
  updateFields,
  title = '消息准入',
}: {
  readonly draft: PlainRecord;
  readonly updateFields: (
    entries: readonly (readonly [readonly string[], unknown])[],
    immediate?: boolean,
  ) => void;
  readonly title?: string;
}) {
  const qqCfg = asObj(draft.qq);
  const groupIds = asArr<number>(qqCfg.group_ids);
  const readOnlyGroupIds = asArr<number>(qqCfg.read_only_group_ids);
  const privateEnabled = asBool(qqCfg.private_enabled, false);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <SwitchField
          label="允许私聊接入"
          checked={privateEnabled}
          onChange={v => updateFields([[['qq', 'private_enabled'], v]], true)}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <DirectoryPicker
            mode="group"
            label="纳管群聊"
            values={groupIds}
            onChange={nextGroups => {
              const nextSet = new Set(nextGroups);
              const nextReadOnly = readOnlyGroupIds.filter(id => nextSet.has(id));
              updateFields(
                [
                  [['qq', 'group_ids'], nextGroups],
                  [['qq', 'read_only_group_ids'], nextReadOnly],
                ],
                true,
              );
            }}
          />
          <DirectoryPicker
            mode="group"
            label="只读群聊"
            values={readOnlyGroupIds}
            onChange={nextReadOnly => {
              const mergedGroups = [...new Set([...groupIds, ...nextReadOnly])];
              updateFields(
                [
                  [['qq', 'group_ids'], mergedGroups],
                  [['qq', 'read_only_group_ids'], nextReadOnly],
                ],
                true,
              );
            }}
          />
        </div>
      </CardContent>
    </Card>
  );
}
