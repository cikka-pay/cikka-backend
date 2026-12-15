import { describe, expect, it } from "vitest";
import { OrderStatus } from "../../generated/prisma/client";
import { checkoutRefOf, isAddressEditable, MAX_ADDRESS_CHANGES_PER_ORDER } from "../../controllers/orders.controller";

describe("order address change rules", () => {
  it("groups multi-item checkout orders by their Razorpay order id", () => {
    expect(checkoutRefOf("order_Pq12AbC-1")).toBe("order_Pq12AbC");
    expect(checkoutRefOf("order_Pq12AbC-12")).toBe("order_Pq12AbC");
    expect(checkoutRefOf("order_Pq12AbC")).toBe("order_Pq12AbC");
  });
  it("leaves other order number formats alone", () => {
    expect(checkoutRefOf("CK-2024-0001")).toBe("CK-2024-0001");
    expect(checkoutRefOf("ORD-55")).toBe("ORD-55");
  });
  it("only PENDING orders without a courier booking are editable", () => {
    expect(isAddressEditable({ status: OrderStatus.PENDING, trackingNumber: null })).toBe(true);
    expect(isAddressEditable({ status: OrderStatus.PENDING, trackingNumber: "AWB123" })).toBe(false);
    for (const s of [OrderStatus.PACKED, OrderStatus.SHIPPED, OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.RETURNED]) {
      expect(isAddressEditable({ status: s, trackingNumber: null })).toBe(false);
    }
  });
  it("allows 2 changes per order", () => {
    expect(MAX_ADDRESS_CHANGES_PER_ORDER).toBe(2);
  });
});
