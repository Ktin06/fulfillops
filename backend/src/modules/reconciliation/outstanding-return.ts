import type { Prisma } from "../../generated/prisma/client";

interface ReconcilableItem {
  quantity: number;
  deliveryResultLines: Array<{ deliveredQuantity: number }>;
  returnReceiptLines: Array<{ quantity: number; notEligibleQuantity: number }>;
}

/** Lượng hàng của một dòng lô còn ở ngoài kho: chưa giao tới khách và chưa đối soát hàng hoàn. */
export function outstandingReturnQuantity(item: ReconcilableItem): number {
  const delivered = item.deliveryResultLines.reduce((sum, line) => sum + line.deliveredQuantity, 0);
  const reconciled = item.returnReceiptLines.reduce(
    (sum, line) => sum + line.quantity + line.notEligibleQuantity,
    0,
  );
  return Math.max(0, item.quantity - delivered - reconciled);
}

/** Kho còn hàng đã bàn giao mà chưa đối soát xong, tức còn có thể phải tiếp nhận hàng hoàn (BR-06). */
export async function hasOutstandingReturns(
  tx: Prisma.TransactionClient,
  warehouseId: string,
): Promise<boolean> {
  const lots = await tx.allocation.findMany({
    where: {
      warehouseId,
      order: { closedShortAt: null },
      shipments: { some: { status: { in: ["HANDED_OVER", "RESULT_RECORDED"] } } },
    },
    select: {
      items: {
        select: {
          quantity: true,
          deliveryResultLines: { select: { deliveredQuantity: true } },
          returnReceiptLines: { select: { quantity: true, notEligibleQuantity: true } },
        },
      },
    },
  });
  return lots.some((lot) => lot.items.some((item) => outstandingReturnQuantity(item) > 0));
}
