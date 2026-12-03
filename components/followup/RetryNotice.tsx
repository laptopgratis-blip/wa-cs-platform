import { AlertTriangle } from 'lucide-react'

import { TONES } from '@/lib/ui-tones'
import { cn } from '@/lib/utils'

// Item PENDING yang sudah pernah gagal — dulu retry tidak terlihat sama
// sekali sampai akhirnya FAILED. Tampilkan alasan terakhir supaya seller
// bisa memperbaiki (mis. tautkan Template Meta) sebelum habis percobaan.
export function RetryNotice({
  reason,
  retryCount,
}: {
  reason: string
  retryCount: number
}) {
  return (
    <p className={cn('flex items-start gap-1.5 text-xs', TONES.warning.text)}>
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        Percobaan terakhir gagal{retryCount > 0 ? ` (${retryCount}x)` : ''}:{' '}
        {reason}
      </span>
    </p>
  )
}
