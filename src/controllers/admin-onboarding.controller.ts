import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { sendSellerWelcomeEmail, sendSellerRejectionEmail, sendMissingDocumentEmail } from "../utils/resend";
import { generateApplicationId } from "../services/auth.service";
import { razorpayRouteService } from "../services/razorpayRoute.service";
import { signSellerToken } from "../utils/jwt";

export const getApplications = asyncHandler(async (req: Request, res: Response) => {
  const { status, search } = req.query;

  const whereClause: any = {};
  if (status && status !== "ALL") {
    whereClause.onboardingStatus = status as any;
  } else {
    // Hide unsubmitted/incomplete draft applications created on signup until Step 5 (Brand) or Submission
    whereClause.onboardingStatus = { in: ["SUBMITTED", "UNDER_REVIEW", "VERIFIED", "REJECTED"] };
  }

  // Hide test accounts created by integration tests from the live admin feed
  whereClause.email = { not: { endsWith: "@testbrand.com" } };

  if (search) {
    whereClause.OR = [
      { businessName: { contains: String(search), mode: "insensitive" } },
      { email: { contains: String(search), mode: "insensitive" } },
      { phone: { contains: String(search), mode: "insensitive" } },
    ];
  }

  const sellers = await prisma.seller.findMany({
    where: whereClause,
    include: {
      onboarding: true,
      settings: true,
      commissionConfig: true,
      agreementConfig: true,
    },
    orderBy: { createdAt: "desc" },
  });

  // Ensure every seller has a CKA029XXX Cikka ID
  for (const seller of sellers) {
    if (seller.onboarding) {
      const currentId = seller.onboarding.applicationId;
      if (!currentId || !currentId.startsWith("CKA029")) {
        let newAppId: string;
        if (currentId && currentId.startsWith("CKA-")) {
          const digits = currentId.replace(/\D/g, "").slice(-3).padStart(3, "0");
          newAppId = `CKA029${digits}`;
        } else {
          newAppId = generateApplicationId();
        }
        await prisma.sellerOnboarding.update({
          where: { sellerId: seller.id },
          data: { applicationId: newAppId },
        }).catch(() => {});
        seller.onboarding.applicationId = newAppId;
      }
    }
  }

  res.json({ applications: sellers });
});

export const getApplicationById = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;

  const seller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: {
      onboarding: true,
      settings: true,
      commissionConfig: true,
      agreementConfig: true,
      notifications: {
        orderBy: { createdAt: "desc" },
        take: 10,
      },
    },
  });

  if (!seller) {
    res.status(404).json({ error: "Seller application not found" });
    return;
  }

  if (seller.onboarding) {
    const currentId = seller.onboarding.applicationId;
    if (!currentId || !currentId.startsWith("CKA029")) {
      let newAppId: string;
      if (currentId && currentId.startsWith("CKA-")) {
        const digits = currentId.replace(/\D/g, "").slice(-3).padStart(3, "0");
        newAppId = `CKA029${digits}`;
      } else {
        newAppId = generateApplicationId();
      }
      await prisma.sellerOnboarding.update({
        where: { sellerId: seller.id },
        data: { applicationId: newAppId },
      }).catch(() => {});
      seller.onboarding.applicationId = newAppId;
    }
  }

  res.json({ application: seller });
});

export const updateApplicationStatus = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;
  const { status, reviewNotes, reviewedBy } = req.body;

  if (!status) {
    res.status(400).json({ error: "Status is required" });
    return;
  }

  const isApproved = status === "VERIFIED";

  // Fetch previous seller status to prevent duplicate email triggers on re-save
  const previousSeller = await prisma.seller.findUnique({ where: { id: sellerId } });

  // Ensure seller onboarding record exists
  const existingOnboarding = await prisma.sellerOnboarding.findUnique({ where: { sellerId } });

  const updatedSeller = await prisma.seller.update({
    where: { id: sellerId },
    data: {
      onboardingStatus: status,
      kycVerified: isApproved,
      ...(existingOnboarding
        ? {
            onboarding: {
              update: {
                verificationNotes: reviewNotes,
                reviewedBy: reviewedBy || "Seller Admin Officer",
                reviewedAt: new Date(),
              },
            },
          }
        : {}),
    },
    include: {
      onboarding: true,
      agreementConfig: true,
      commissionConfig: true,
    },
  });

  // Create real-time notification for the seller's dashboard
  await prisma.notification.create({
    data: {
      sellerId,
      type: "KYB",
      title: isApproved ? "Application Approved! 🎉" : `Application Status Updated: ${status}`,
      body: isApproved
        ? "Your Cikka Seller Application has been fully verified and approved by Compliance! Please review and e-sign your Merchant Agreement to activate your dashboard."
        : `Your seller application status is now ${status}. ${reviewNotes || ""}`,
    },
  });

  // Provision Razorpay Route Linked Account whenever seller is approved
  if (isApproved) {
    const targetEmail = (updatedSeller.email && updatedSeller.email.trim())
      || (updatedSeller.onboarding?.signatoryEmail && updatedSeller.onboarding.signatoryEmail.trim());

    if (!targetEmail) {
      console.warn(`[Admin Approval] Skipping Razorpay Route linked account creation for ${sellerId}: verified email missing.`);
    } else {
      try {
        const linkedAccResult = await razorpayRouteService.createLinkedAccount({
          sellerId: updatedSeller.id,
          businessName: updatedSeller.businessName || updatedSeller.onboarding?.businessName || "Merchant Partner",
          businessType: updatedSeller.onboarding?.businessType as any,
          email: targetEmail,
          phone: updatedSeller.phone,
          signatoryName: updatedSeller.onboarding?.signatoryName || undefined,
          panNumber: updatedSeller.onboarding?.panNumber || updatedSeller.onboarding?.signatoryPersonalPan || undefined,
          gstNumber: updatedSeller.onboarding?.gstNumber || undefined,
          bankAccountNumber: updatedSeller.onboarding?.bankAccountNumber || undefined,
          bankIfsc: updatedSeller.onboarding?.bankIfsc || undefined,
          bankAccountHolder: updatedSeller.onboarding?.bankAccountHolder || undefined,
          address: updatedSeller.onboarding?.pickupAddress as any,
        });
        console.log(`[Admin Approval] Razorpay Route Linked Account status: ${linkedAccResult.status}, ID: ${linkedAccResult.accountId}`);
      } catch (err: any) {
        console.warn(`[Razorpay Route Auto-Provisioning Notice] ${err.message}`);
      }
    }
  }

  // Send Resend Welcome Email to Seller ONCE when status transitions to VERIFIED
  if (isApproved && previousSeller?.onboardingStatus !== "VERIFIED") {
    const sellerEmail = (updatedSeller.email || updatedSeller.onboarding?.signatoryEmail)?.trim();
    if (sellerEmail && sellerEmail.includes("@")) {
      const magicToken = signSellerToken(updatedSeller.id, "30d");
      const portalUrl = (
        process.env.SELLER_PORTAL_URL ||
        process.env.FRONTEND_URL ||
        "https://seller.cikka.club"
      ).replace(/\/+$/, "");
      const agreementUrl = `${portalUrl}/merchant-agreement?token=${magicToken}`;

      sendSellerWelcomeEmail({
        to: sellerEmail,
        sellerName: updatedSeller.businessName || updatedSeller.onboarding?.signatoryName || "Partner",
        token: magicToken,
        actionUrl: agreementUrl,
      }).catch((err) => console.error("Failed to send welcome email via Resend:", err));
    }
  }

  // Send Resend Rejection Email to Seller ONCE when status transitions to REJECTED
  if (status === "REJECTED" && previousSeller?.onboardingStatus !== "REJECTED") {
    const sellerEmail = (updatedSeller.email || updatedSeller.onboarding?.signatoryEmail)?.trim();
    if (sellerEmail && sellerEmail.includes("@")) {
      sendSellerRejectionEmail({
        to: sellerEmail,
        sellerName: updatedSeller.businessName || updatedSeller.onboarding?.signatoryName || "Partner",
        reason: reviewNotes || "Document verification details required updating",
      }).catch((err) => console.error("Failed to send rejection email via Resend:", err));
    }
  }

  const finalSeller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: {
      onboarding: true,
      agreementConfig: true,
      commissionConfig: true,
    },
  });

  res.json({ message: "Application status updated successfully", seller: finalSeller || updatedSeller });
});

export const verifyPanManually = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;
  const { verified = true } = req.body || {};
  const adminActor = (req as any).admin?.email || (req as any).admin?.id || "admin";

  const onboarding = await prisma.sellerOnboarding.update({
    where: { sellerId },
    data: {
      panVerified: Boolean(verified),
      panVerifiedAt: verified ? new Date() : null,
      panVerifiedBy: verified ? String(adminActor) : null,
    },
  });

  res.json({
    success: true,
    message: verified ? "PAN marked as verified" : "PAN verification reset",
    onboarding,
  });
});

export const notifyMissingDocument = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;
  const { documentKey, documentTitle, reason } = req.body;

  if (!documentTitle || !reason) {
    res.status(400).json({ error: "Document title and rejection reason are required" });
    return;
  }

  const onboarding = await prisma.sellerOnboarding.findUnique({
    where: { sellerId },
  });

  if (!onboarding) {
    res.status(404).json({ error: "Seller onboarding record not found" });
    return;
  }

  const existingDocs = (onboarding.missingDocuments as any[]) || [];
  const newMissingItem = {
    key: documentKey || `doc_${Date.now()}`,
    title: documentTitle,
    reason,
    requestedAt: new Date().toISOString(),
    resolved: false,
  };

  const updatedDocs = [newMissingItem, ...existingDocs];

  await prisma.sellerOnboarding.update({
    where: { sellerId },
    data: {
      missingDocuments: updatedDocs,
      verificationNotes: `Missing Document requested: ${documentTitle} - Reason: ${reason}`,
    },
  });

  // Create real-time notification for the seller's dashboard
  const notification = await prisma.notification.create({
    data: {
      sellerId,
      type: "KYB",
      title: `Action Required: Document Issue (${documentTitle})`,
      body: `Verification Notice: ${reason}. Please update or re-upload your ${documentTitle} in the onboarding portal.`,
      metadata: { missingDocumentKey: newMissingItem.key, title: documentTitle, reason },
    },
  });

  // Also dispatch real-time Resend email notice directly to seller
  const seller = await prisma.seller.findUnique({
    where: { id: sellerId },
    select: { email: true, businessName: true },
  });
  const targetEmail = (seller?.email || onboarding.signatoryEmail)?.trim();
  if (targetEmail && targetEmail.includes("@")) {
    sendMissingDocumentEmail({
      to: targetEmail,
      sellerName: seller?.businessName || onboarding.signatoryName || "Partner",
      documentTitle,
      reason,
      uploadLink: `${config.sellerPortalUrl}/onboarding`,
    }).catch((err) => console.error("Failed to send missing document email via Resend:", err));
  }

  res.json({
    message: "Missing document notification sent to seller",
    missingDocument: newMissingItem,
    notification,
  });
});

export const deleteApplication = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;

  const seller = await prisma.seller.findUnique({ where: { id: sellerId } });
  if (!seller) {
    res.status(404).json({ error: "Seller application not found" });
    return;
  }

  // A company with real trading history (orders / settlements) must never be erased: orders, returns and
  // payouts are financial + legal records. The admin can deactivate it instead (POST /sellers/:id/deactivate).
  const [orders, settlements] = await Promise.all([
    prisma.order.count({ where: { sellerId } }),
    prisma.settlement.count({ where: { sellerId } }),
  ]);
  if (orders > 0 || settlements > 0) {
    res.status(409).json({
      error: `This company has ${orders} order(s) and ${settlements} settlement(s) on record, so it cannot be permanently deleted. Deactivate it instead: it is hidden from the Mall and blocked from selling, and its records stay intact.`,
      code: "HAS_HISTORY",
      orders,
      settlements,
    });
    return;
  }

  try {
    // Products have no orders/returns here (checked above), so they and their variants can go with the company.
    await prisma.$transaction([
      prisma.notification.deleteMany({ where: { sellerId } }),
      prisma.sellerAgreementConfig.deleteMany({ where: { sellerId } }),
      prisma.sellerCommissionConfig.deleteMany({ where: { sellerId } }),
      prisma.sellerSettings.deleteMany({ where: { sellerId } }),
      prisma.sellerOnboarding.deleteMany({ where: { sellerId } }),
      prisma.product.deleteMany({ where: { sellerId } }),
      prisma.seller.delete({ where: { id: sellerId } }),
    ]);
  } catch (err: any) {
    if (err?.code === "P2003") {
      res.status(409).json({ error: "This company is still referenced by other records and cannot be deleted. Deactivate it instead.", code: "HAS_HISTORY" });
      return;
    }
    throw err;
  }

  console.warn(`[admin] seller ${sellerId} (${seller.businessName || seller.phone}) permanently deleted by admin ${req.admin?.id ?? "?"}`);
  res.json({ message: "Company permanently deleted", sellerId });
});

/** Take a company off the platform without destroying its records: suspended + all its products delisted. */
export const deactivateSeller = asyncHandler(async (req: Request, res: Response) => {
  const { sellerId } = req.params;
  const reason = String(req.body?.reason || "Removed by Cikka admin").slice(0, 300);
  const seller = await prisma.seller.findUnique({ where: { id: sellerId }, select: { id: true, businessName: true } });
  if (!seller) {
    res.status(404).json({ error: "Seller not found" });
    return;
  }
  const [, delisted] = await prisma.$transaction([
    prisma.seller.update({ where: { id: sellerId }, data: { isSuspended: true, suspendedAt: new Date(), suspensionReason: reason } }),
    prisma.product.updateMany({ where: { sellerId, status: { not: "INACTIVE" } }, data: { status: "INACTIVE" } }),
  ]);
  console.warn(`[admin] seller ${sellerId} deactivated by admin ${req.admin?.id ?? "?"}: ${reason}`);
  res.json({ message: "Company deactivated", sellerId, productsDelisted: delisted.count });
});

/**
 * Admin removes a product. Never-sold products are deleted outright; a product that appears in any order or
 * return is only delisted (INACTIVE) so order history, invoices and refunds keep working.
 */
export const deleteProduct = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const product = await prisma.product.findUnique({ where: { id }, select: { id: true, name: true, sellerId: true } });
  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  const [orderItems, returns] = await Promise.all([
    prisma.orderItem.count({ where: { productId: id } }),
    prisma.return.count({ where: { productId: id } }),
  ]);
  if (orderItems > 0 || returns > 0) {
    await prisma.product.update({ where: { id }, data: { status: "INACTIVE" } });
    console.warn(`[admin] product ${id} delisted (has order history) by admin ${req.admin?.id ?? "?"}`);
    res.json({ action: "delisted", message: "This product has order history, so it was delisted (hidden from the Mall) instead of deleted.", productId: id });
    return;
  }
  await prisma.product.delete({ where: { id } }); // variants cascade
  console.warn(`[admin] product ${id} (${product.name}) deleted by admin ${req.admin?.id ?? "?"}`);
  res.json({ action: "deleted", message: "Product deleted", productId: id });
});

export const getApprovedSellers = asyncHandler(async (req: Request, res: Response) => {
  let sellers: any[] = [];
  try {
    sellers = await prisma.seller.findMany({
      where: { 
        onboardingStatus: "VERIFIED",
        OR: [
          { email: null },
          { email: { not: { endsWith: "@testbrand.com" } } }
        ]
      },
      include: {
        onboarding: true,
        settings: true,
        products: {
          where: {
            OR: [
              { status: 'PENDING_APPROVAL' },
              { pendingPrice: { not: null } }
            ]
          },
          select: { id: true, status: true, pendingPrice: true }
        }
      },
      orderBy: { updatedAt: "desc" },
    });
  } catch (dbErr: any) {
    console.warn("[adminOnboarding.getApprovedSellers] Primary query failed (falling back):", dbErr?.message);
    try {
      sellers = await prisma.seller.findMany({
        where: { 
          onboardingStatus: "VERIFIED",
          OR: [
            { email: null },
            { email: { not: { endsWith: "@testbrand.com" } } }
          ]
        },
        include: {
          onboarding: true,
          settings: true,
          products: {
            where: { status: 'PENDING_APPROVAL' },
            select: { id: true, status: true }
          }
        },
        orderBy: { updatedAt: "desc" },
      });
    } catch (fallbackErr: any) {
      console.warn("[adminOnboarding.getApprovedSellers] Secondary query failed (falling back to sellers-only):", fallbackErr?.message);
      sellers = await prisma.seller.findMany({
        where: { 
          onboardingStatus: "VERIFIED",
          OR: [
            { email: null },
            { email: { not: { endsWith: "@testbrand.com" } } }
          ]
        },
        include: {
          onboarding: true,
          settings: true,
        },
        orderBy: { updatedAt: "desc" },
      });
    }
  }

  // Ensure every seller has a CKA029XXX Cikka ID
  for (const seller of sellers) {
    if (seller.onboarding) {
      const currentId = seller.onboarding.applicationId;
      if (!currentId || !currentId.startsWith("CKA029")) {
        let newAppId: string;
        if (currentId && currentId.startsWith("CKA-")) {
          const digits = currentId.replace(/\D/g, "").slice(-3).padStart(3, "0");
          newAppId = `CKA029${digits}`;
        } else {
          newAppId = generateApplicationId();
        }
        await prisma.sellerOnboarding.update({
          where: { sellerId: seller.id },
          data: { applicationId: newAppId },
        }).catch(() => {});
        seller.onboarding.applicationId = newAppId;
      }
    }
  }

  const enrichedSellers = sellers.map(s => {
    const productsList = s.products || [];
    const pendingProducts = productsList.filter((p: any) => p.status === 'PENDING_APPROVAL');
    const pendingPriceReqs = productsList.filter((p: any) => p.pendingPrice !== undefined && p.pendingPrice !== null);
    return {
      ...s,
      cikkaId: s.onboarding?.applicationId || null,
      pendingProductsCount: pendingProducts.length,
      pendingPriceRequestsCount: pendingPriceReqs.length,
    };
  });

  res.json(enrichedSellers);
});

export const getSellerProducts = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const products = await prisma.product.findMany({
      where: { sellerId: id },
      include: { variants: true },
      orderBy: { createdAt: "desc" },
    });
    res.json(products);
  } catch (err: any) {
    console.warn(`[getSellerProducts] Primary query failed for seller ${id} (falling back):`, err?.message);
    try {
      const fallbackProducts = await prisma.product.findMany({
        where: { sellerId: id },
        select: {
          id: true,
          sellerId: true,
          name: true,
          brandName: true,
          sku: true,
          category: true,
          description: true,
          mrp: true,
          price: true,
          gstSlab: true,
          loyaltyPoints: true,
          stockQty: true,
          lowStockThreshold: true,
          weightGrams: true,
          dimLengthCm: true,
          dimWidthCm: true,
          dimHeightCm: true,
          fulfillmentType: true,
          dispatchDays: true,
          imageUrls: true,
          videoUrl: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          variants: true,
        },
        orderBy: { createdAt: "desc" },
      });
      const normalized = fallbackProducts.map((p: any) => ({
        ...p,
        pendingPrice: null,
        pendingMrp: null,
        priceRequestedAt: null,
      }));
      res.json(normalized);
    } catch (fallbackErr: any) {
      console.error(`[getSellerProducts] Fallback query failed for seller ${id}:`, fallbackErr?.message);
      res.json([]);
    }
  }
});

/** Cross-seller approval queue: new/changed products awaiting review and live products with a price request. */
export const getProductApprovalQueue = asyncHandler(async (_req: Request, res: Response) => {
  const include = {
    seller: { select: { id: true, businessName: true, onboardingStatus: true, isSuspended: true } },
  };
  const [pending, priceRequests] = await Promise.all([
    prisma.product.findMany({
      where: { status: "PENDING_APPROVAL" },
      include,
      orderBy: { updatedAt: "asc" },
      take: 500,
    }),
    prisma.product.findMany({
      where: { pendingPrice: { not: null }, status: { not: "PENDING_APPROVAL" } },
      include,
      orderBy: { priceRequestedAt: "asc" },
      take: 500,
    }),
  ]);
  res.json({ pending, priceRequests });
});

export const updateProductApproval = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status, rejectionReason } = req.body; // ACTIVE or REJECTED

  if (!["ACTIVE", "REJECTED"].includes(status)) {
    res.status(400).json({ error: "Invalid status" });
    return;
  }
  const reason = typeof rejectionReason === "string" ? rejectionReason.trim() : "";
  if (status === "REJECTED" && reason.length < 5) {
    res.status(400).json({ error: "A reason is required to decline a product" });
    return;
  }
  if (status === "ACTIVE") {
    const target = await prisma.product.findUnique({
      where: { id },
      select: { seller: { select: { isSuspended: true, onboardingStatus: true } } },
    });
    if (!target) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    if (target.seller?.isSuspended || target.seller?.onboardingStatus !== "VERIFIED") {
      res.status(400).json({ error: "Seller is suspended or not KYB-verified; product can't go live" });
      return;
    }
  }
  const moderation = {
    status,
    rejectionReason: status === "REJECTED" ? reason.slice(0, 500) : null,
    reviewedAt: new Date(),
  };

  let product: any;
  try {
    product = await prisma.product.update({
      where: { id },
      data: moderation,
    });
  } catch (err: any) {
    console.warn(`[updateProductApproval] Standard update failed, trying selective update:`, err?.message);
    product = await prisma.product.update({
      where: { id },
      data: { status },
      select: {
        id: true,
        sellerId: true,
        name: true,
        sku: true,
        status: true,
      },
    });
  }

  // Notify seller of catalog approval or rejection with notes
  const title = status === "ACTIVE"
    ? `Product Approved: ${product.name}`
    : `Product Moderation Rejected: ${product.name}`;
  const body = status === "ACTIVE"
    ? `Your product "${product.name}" (SKU: ${product.sku}) has been approved and is now live on Cikka Mall.`
    : `Your product "${product.name}" was declined. Reason: ${reason}`;

  await prisma.notification.create({
    data: {
      sellerId: product.sellerId,
      type: "PRODUCT" as any,
      title,
      body,
      metadata: {
        productId: product.id,
        sku: product.sku,
        status,
        rejectionReason: status === "REJECTED" ? reason : null,
      },
    },
  }).catch(() => {});

  res.json(product);
});

export const updateProductPriceApproval = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { action, rejectionReason } = req.body; // "APPROVE" | "REJECT"

  if (!["APPROVE", "REJECT"].includes(action)) {
    res.status(400).json({ error: "Invalid action. Must be APPROVE or REJECT" });
    return;
  }

  const existing = await prisma.product.findUnique({ where: { id } });
  if (!existing) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  if (action === "APPROVE") {
    if (!existing.pendingPrice) {
      res.status(400).json({ error: "No pending price update found for this product" });
      return;
    }

    const updated = await prisma.product.update({
      where: { id },
      data: {
        price: existing.pendingPrice,
        mrp: existing.pendingMrp !== null ? existing.pendingMrp : existing.mrp,
        pendingPrice: null,
        pendingMrp: null,
        priceRequestedAt: null,
        status: "ACTIVE",
      },
    });

    await prisma.notification.create({
      data: {
        sellerId: existing.sellerId,
        type: "PRODUCT" as any,
        title: `Price Update Approved: ${existing.name}`,
        body: `Your new price for "${existing.name}" (SKU: ${existing.sku}) of ₹${Number(updated.price).toFixed(2)} has been approved and is now active on Cikka Mall.`,
        metadata: {
          productId: existing.id,
          sku: existing.sku,
          newPrice: Number(updated.price),
          newMrp: updated.mrp ? Number(updated.mrp) : undefined,
          status: "APPROVED",
        },
      },
    }).catch(() => {});

    res.json(updated);
  } else {
    // REJECT
    const updated = await prisma.product.update({
      where: { id },
      data: {
        pendingPrice: null,
        pendingMrp: null,
        priceRequestedAt: null,
      },
    });

    await prisma.notification.create({
      data: {
        sellerId: existing.sellerId,
        type: "PRODUCT" as any,
        title: `Price Update Rejected: ${existing.name}`,
        body: `Your requested price update for "${existing.name}" (SKU: ${existing.sku}) was rejected.${rejectionReason ? ` Notes: ${rejectionReason}` : ''} The product remains active at ₹${Number(existing.price).toFixed(2)}.`,
        metadata: {
          productId: existing.id,
          sku: existing.sku,
          rejectionReason: rejectionReason || null,
          currentPrice: Number(existing.price),
          status: "REJECTED",
        },
      },
    }).catch(() => {});

    res.json(updated);
  }
});

