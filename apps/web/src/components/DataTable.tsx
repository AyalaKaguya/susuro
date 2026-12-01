import { useId } from 'react';
import {
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

export interface TableColumn<T> {
  readonly key: string;
  readonly label: string;
  readonly render: (row: T) => React.ReactNode;
}

export function DataTable<T>({
  caption,
  columns,
  rows,
  rowKey,
  emptyText = '暂无数据',
  fillHeight = false,
}: {
  readonly caption: string;
  readonly columns: readonly TableColumn<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T, index: number) => string;
  readonly emptyText?: string;
  readonly fillHeight?: boolean;
}) {
  const captionId = useId();
  const [firstCol, ...restCols] = columns;

  return (
    <div
      tabIndex={0}
      role="region"
      aria-labelledby={captionId}
      className={`table-wrapper rounded-lg border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${fillHeight ? 'is-fill' : ''}`}
    >
      <table data-slot="table" className="w-full caption-bottom text-sm">
        <TableCaption id={captionId} className="sr-only">
          {caption}
        </TableCaption>
        <TableHeader>
          <TableRow>
            {columns.map(col => (
              <TableHead key={col.key} scope="col" className="px-3">
                {col.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow>
              <TableCell
                colSpan={Math.max(1, columns.length)}
                className="px-3 py-6 text-center text-muted-foreground"
              >
                {emptyText}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((row, idx) => (
              <TableRow key={rowKey(row, idx)}>
                {firstCol ? (
                  <th
                    scope="row"
                    className="border-b border-border px-3 py-2.5 align-middle text-sm font-medium whitespace-nowrap text-foreground"
                  >
                    {firstCol.render(row)}
                  </th>
                ) : null}
                {restCols.map(col => (
                  <TableCell
                    key={col.key}
                    data-label={col.label}
                    className="border-b border-border px-3 py-2.5 whitespace-normal"
                  >
                    {col.render(row)}
                  </TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </table>
    </div>
  );
}
