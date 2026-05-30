import { NextRequest } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { randomUUID } from "crypto";
import { ApiResponse } from "@/server/utils/api-response";
import { AppError, NotFoundError, ForbiddenError, BadRequestError } from "@/server/utils/errors";
import { AuthUtils } from "@/server/utils/auth";
import { CreateDisbursementSchema } from "@/server/validations/finance.schema";
import {
  db,
  fiatTransactions,
  organizationFiatBalances,
  organizations,
  users,
} from "@/server/db";
import { createFiatProvider, type FiatProviderPreference } from "@/server/services/fiat";

function buildTransferReference(organizationId: string): string {
  const compactOrgId = organizationId.replace(/-/g, "").slice(0, 12);
  return `trf_${compactOrgId}_${randomUUID().replace(/-/g, "")}`;
}

/**
 * POST /api/v1/finance/transfer
 * Initiate an outbound fiat transfer (wire/ACH) from organization balance to external recipient.
 */
export async function POST(req: NextRequest) {
  try {
    const { userId } = await AuthUtils.authenticateRequestOrRefreshCookie(req);

    const payload = await req.json();
    const parsed = CreateDisbursementSchema.safeParse(payload);
    if (!parsed.success) {
      return ApiResponse.error("Invalid request body", 400, parsed.error.flatten().fieldErrors);
    }

    const input = parsed.data;

    const [user] = await db
      .select({ organizationId: users.organizationId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user?.organizationId) {
      throw new ForbiddenError("User is not associated with any organization");
    }

    const [organization] = await db
      .select({ id: organizations.id, providerPreference: organizations.providerPreference })
      .from(organizations)
      .where(and(eq(organizations.id, user.organizationId), isNull(organizations.deletedAt)))
      .limit(1);

    if (!organization) {
      throw new NotFoundError("Organization not found");
    }

    const amountKobo = BigInt(input.amount);

    const balance = await db
      .select({ balance: organizationFiatBalances.balance })
      .from(organizationFiatBalances)
      .where(eq(organizationFiatBalances.organizationId, organization.id))
      .limit(1)
      .then((rows: any) => rows?.[0]?.balance ?? BigInt(0));

    if (balance < amountKobo) {
      return ApiResponse.error("Insufficient funds", 400);
    }

    const providerPreference: FiatProviderPreference = organization.providerPreference;
    const provider = createFiatProvider(providerPreference);
    const reference = buildTransferReference(organization.id);

    // Create pending transaction
    await db.insert(fiatTransactions).values({
      organizationId: organization.id,
      amount: amountKobo,
      type: "payout",
      status: "pending",
      provider: providerPreference,
      providerReference: reference,
      reference,
      metadata: {
        destinationBankCode: input.destinationBankCode,
        destinationAccountNumber: input.destinationAccountNumber,
        destinationAccountName: input.destinationAccountName,
        narration: input.narration,
      },
    });

    // Deduct balance
    await db
      .update(organizationFiatBalances)
      .set({ balance: (balance - amountKobo) as any })
      .where(eq(organizationFiatBalances.organizationId, organization.id));

    try {
      const disbursement = await provider.disburse({
        amount: Number(input.amount),
        reference,
        narration: input.narration,
        destinationBankCode: input.destinationBankCode,
        destinationAccountNumber: input.destinationAccountNumber,
        destinationAccountName: input.destinationAccountName,
        currency: input.currency,
      });

      // Update transaction with provider response
      await db
        .update(fiatTransactions)
        .set({
          status: disbursement.status,
          providerReference: disbursement.providerReference,
          metadata: {
            ...disbursement,
            originalRequest: {
              destinationBankCode: input.destinationBankCode,
              destinationAccountNumber: input.destinationAccountNumber,
              destinationAccountName: input.destinationAccountName,
              narration: input.narration,
            },
          },
        })
        .where(eq(fiatTransactions.reference, reference));

      return ApiResponse.success(
        {
          reference: disbursement.reference ?? reference,
          provider: providerPreference,
          providerReference: disbursement.providerReference,
          status: disbursement.status,
          amount: disbursement.amount ?? input.amount,
          fee: disbursement.fee ?? null,
        },
        "Transfer initiated",
      );
    } catch (err) {
      // On provider failure, mark transaction failed and refund balance
      await db
        .update(fiatTransactions)
        .set({ status: "failed" })
        .where(eq(fiatTransactions.reference, reference));

      await db
        .update(organizationFiatBalances)
        .set({ balance: (balance as bigint) })
        .where(eq(organizationFiatBalances.organizationId, organization.id));

      console.error("[Transfer provider error]", err);
      return ApiResponse.error("Failed to initiate transfer", 502);
    }
  } catch (error) {
    if (error instanceof AppError) {
      return ApiResponse.error(error.message, error.statusCode, error.errors);
    }

    console.error("[Finance Transfer POST Error]", error);
    return ApiResponse.error("Internal server error", 500);
  }
}
