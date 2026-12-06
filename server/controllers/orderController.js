
const mongoose = require("mongoose");

const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const Notification = require("../models/Notification");

const crypto = require("crypto");
const razorpay = require("../config/razorpay");

const sendEmail = require("../utils/sendEmail");
const orderConfirmationTemplate = require("../utils/orderConfirmationTemplate");

const {
  sendOrderPlacedWhatsApp,
} = require("../utils/orderWhatsApp");

const generateInvoicePdf = require("../utils/generateInvoicePdf");

// =====================================
// CONSTANTS
// =====================================

const ALLOWED_SIZES = [
  "XS",
  "S",
  "M",
  "L",
  "XL",
  "XXL",
  "Free Size",
];

// =====================================
// HELPERS
// =====================================

const normalizeCode = (code = "") => {
  return String(code).trim().toUpperCase();
};

const calculateCouponDiscount = (coupon, subtotal) => {
  let discountAmount = 0;

  if (coupon.discountType === "Percentage") {
    discountAmount =
      (Number(subtotal) * Number(coupon.discountValue)) / 100;

    if (
      coupon.maximumDiscountAmount !== null &&
      coupon.maximumDiscountAmount !== undefined
    ) {
      discountAmount = Math.min(
        discountAmount,
        Number(coupon.maximumDiscountAmount)
      );
    }
  } else {
    discountAmount = Number(coupon.discountValue);
  }

  discountAmount = Math.min(discountAmount, Number(subtotal));

  return Math.max(Math.round(discountAmount), 0);
};

const getSizeStock = (product, size) => {
  const sizeStock = product.sizeStock;

  if (sizeStock instanceof Map) {
    return Number(sizeStock.get(size) || 0);
  }

  return Number(sizeStock?.[size] || 0);
};

const validateCouponForCustomer = async ({
  couponCode,
  customerId,
  subtotal,
}) => {
  const normalizedCode = normalizeCode(couponCode);

  if (!normalizedCode) {
    return {
      coupon: null,
      discountAmount: 0,
    };
  }

  const coupon = await Coupon.findOne({
    code: normalizedCode,
  });

  if (!coupon) {
    const error = new Error("Invalid coupon code");
    error.statusCode = 400;
    throw error;
  }

  if (!coupon.isActive) {
    const error = new Error("This coupon is inactive");
    error.statusCode = 400;
    throw error;
  }

  const now = new Date();

  if (coupon.startDate && now < new Date(coupon.startDate)) {
    const error = new Error("This coupon is not active yet");
    error.statusCode = 400;
    throw error;
  }

  if (coupon.expiryDate && now > new Date(coupon.expiryDate)) {
    const error = new Error("This coupon has expired");
    error.statusCode = 400;
    throw error;
  }

  if (
    coupon.usageLimit !== null &&
    coupon.usageLimit !== undefined &&
    Number(coupon.usedCount) >= Number(coupon.usageLimit)
  ) {
    const error = new Error("This coupon usage limit is over");
    error.statusCode = 400;
    throw error;
  }

  if (Number(subtotal) < Number(coupon.minimumOrderAmount || 0)) {
    const requiredAmount =
      Number(coupon.minimumOrderAmount || 0) - Number(subtotal);

    const error = new Error(
      `Add ₹${requiredAmount.toLocaleString("en-IN")} more to use this coupon`
    );

    error.statusCode = 400;
    throw error;
  }

  if (coupon.oneUsePerCustomer) {
    const alreadyUsed = coupon.usedBy?.some(
      (entry) =>
        String(entry.customerId) === String(customerId)
    );

    if (alreadyUsed) {
      const error = new Error("You have already used this coupon");
      error.statusCode = 400;
      throw error;
    }
  }

  return {
    coupon,
    discountAmount: calculateCouponDiscount(coupon, subtotal),
  };
};

// =====================================
// DEDUCT STOCK
// =====================================

const deductOrderStock = async (order, session) => {
  for (const item of order.items) {
    const size = String(item.selectedSize || "").trim();
    const qty = Number(item.qty);

    if (!ALLOWED_SIZES.includes(size) || !Number.isInteger(qty) || qty < 1) {
      throw new Error(`Invalid size or quantity for ${item.name}`);
    }

    const stockPath = `sizeStock.${size}`;

    const result = await Product.updateOne(
      {
        _id: item.productId,
        [stockPath]: { $gte: qty },
      },
      {
        $inc: {
          [stockPath]: -qty,
          stock: -qty,
        },
      },
      { session }
    );

    if (result.modifiedCount !== 1) {
      throw new Error(
        `Insufficient stock for ${item.name} - Size ${size}. Please try again.`
      );
    }
  }
};

// =====================================
// RESTORE STOCK
// =====================================

const restoreOrderStock = async (order, session) => {
  if (!order.stockDeducted) {
    return;
  }

  for (const item of order.items) {
    const size = String(item.selectedSize || "").trim();
    const qty = Number(item.qty);

    if (!ALLOWED_SIZES.includes(size) || !Number.isInteger(qty) || qty < 1) {
      throw new Error(`Invalid stock restoration data for ${item.name}`);
    }

    const stockPath = `sizeStock.${size}`;

    const result = await Product.updateOne(
      { _id: item.productId },
      {
        $inc: {
          [stockPath]: qty,
          stock: qty,
        },
      },
      { session }
    );

    if (result.matchedCount !== 1) {
      throw new Error(`Product not found while restoring stock: ${item.name}`);
    }
  }

  order.stockDeducted = false;
};

// =====================================
// CREATE ORDER
// =====================================

exports.createOrder = async (req, res) => {
  try {
    const {
      customer,
      address,
      items,
      paymentMethod,
      couponCode,
    } = req.body;

    // ONLY RAZORPAY ALLOWED

    if (paymentMethod !== "Razorpay") {
      return res.status(400).json({
        success: false,
        message: "Please use Razorpay to complete your payment.",
      });
    }

    // CUSTOMER VALIDATION

    if (!customer?.name?.trim() || !customer?.phone?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Customer name and phone are required",
      });
    }

    // ADDRESS VALIDATION

    if (
      !address?.house?.trim() ||
      !address?.city?.trim() ||
      !address?.state?.trim() ||
      !address?.pincode?.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "Complete delivery address is required",
      });
    }

    // CART VALIDATION

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Your cart is empty",
      });
    }

    // PRODUCT ID VALIDATION

    const requestedProductIds = items.map((item) => item.productId);

    const invalidProductId = requestedProductIds.find(
      (id) => !mongoose.Types.ObjectId.isValid(id)
    );

    if (invalidProductId) {
      return res.status(400).json({
        success: false,
        message: "Invalid product in cart",
      });
    }

    // FETCH PRODUCTS

    const products = await Product.find({
      _id: { $in: requestedProductIds },
      isActive: { $ne: false },
    }).lean();

    const productMap = new Map(
      products.map((product) => [
        String(product._id),
        product,
      ])
    );

    const sanitizedItems = [];

    // CHECK CART ITEMS AND SIZE STOCK

    for (const item of items) {
      const product = productMap.get(String(item.productId));

      if (!product) {
        return res.status(400).json({
          success: false,
          message: "One or more products are unavailable",
        });
      }

      const qty = Number(item.qty);
      const selectedSize = String(item.selectedSize || "").trim();

      if (!Number.isInteger(qty) || qty < 1) {
        return res.status(400).json({
          success: false,
          message: `Invalid quantity for ${product.name}`,
        });
      }

      if (
        !selectedSize ||
        !ALLOWED_SIZES.includes(selectedSize) ||
        !Array.isArray(product.sizes) ||
        !product.sizes.includes(selectedSize)
      ) {
        return res.status(400).json({
          success: false,
          message: `Please select a valid size for ${product.name}`,
        });
      }

      const availableStock = getSizeStock(product, selectedSize);

      if (availableStock < qty) {
        return res.status(400).json({
          success: false,
          message: `Only ${availableStock} item(s) available in size ${selectedSize} for ${product.name}`,
        });
      }

      sanitizedItems.push({
        productId: String(product._id),
        name: product.name,
        image: product.image || "",
        price: Number(product.price),
        qty,
        selectedSize,
      });
    }

    // AGGREGATE DUPLICATE PRODUCT/SIZE LINES

    const requestedStock = new Map();

    for (const item of sanitizedItems) {
      const key = `${item.productId}-${item.selectedSize}`;

      requestedStock.set(
        key,
        (requestedStock.get(key) || 0) + item.qty
      );
    }

    for (const [key, requestedQty] of requestedStock) {
      const separatorIndex = key.lastIndexOf("-");
      const productId = key.slice(0, separatorIndex);
      const size = key.slice(separatorIndex + 1);

      const product = productMap.get(productId);
      const availableStock = getSizeStock(product, size);

      if (availableStock < requestedQty) {
        return res.status(400).json({
          success: false,
          message: `Only ${availableStock} item(s) available in size ${size} for ${product.name}`,
        });
      }
    }

    // CALCULATE SUBTOTAL

    const subtotal = sanitizedItems.reduce(
      (sum, item) => sum + Number(item.price) * Number(item.qty),
      0
    );

    // VALIDATE COUPON

    const { coupon, discountAmount } =
      await validateCouponForCustomer({
        couponCode,
        customerId: req.customer._id,
        subtotal,
      });

    // FINAL AMOUNT

    const amount = Math.max(subtotal - discountAmount, 0);

    if (amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment amount",
      });
    }

    // GENERATE ORDER ID

    const orderId = `PF${Date.now()}`;

    // CREATE ORDER - NO STOCK DEDUCTION HERE

    const order = await Order.create({
      customerId: req.customer._id,
      orderId,

      customer: {
        name: customer.name.trim(),
        phone: customer.phone.trim(),
        email: customer.email?.trim() || "",
      },

      address: {
        house: address.house.trim(),
        city: address.city.trim(),
        state: address.state.trim(),
        pincode: address.pincode.trim(),
      },

      items: sanitizedItems,
      subtotal,
      discountAmount,
      amount,

      couponCode: coupon?.code || "",
      couponId: coupon?._id || null,

      paymentMethod: "Razorpay",
      paymentStatus: "Pending",
      status: "Pending",
      stockDeducted: false,
    });

    // ADMIN NOTIFICATION

    await Notification.create({
      type: "order",
      title: "New Order Received",
      message: `Order ${order.orderId} placed by ${order.customer.name}`,
      referenceId: order._id,
      actionUrl: "/admin-dashboard/orders",
      priority: "high",
      read: false,
    });


    console.log(
      `Razorpay order created: ${order.orderId} | ₹${order.amount}`
    );

    return res.status(201).json({
      success: true,
      message: "Order created successfully",
      order,
    });
  } catch (error) {
    console.error("Create order error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Order create failed",
    });
  }
};

// =====================================
// CREATE RAZORPAY ORDER
// =====================================

exports.createRazorpayOrder = async (req, res) => {
  try {
    const { orderId } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID",
      });
    }

    const order = await Order.findOne({
      _id: orderId,
      customerId: req.customer._id,
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.paymentMethod !== "Razorpay") {
      return res.status(400).json({
        success: false,
        message: "This is not a Razorpay payment order",
      });
    }

    if (order.paymentStatus === "Paid") {
      return res.status(400).json({
        success: false,
        message: "Order is already paid",
      });
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({
        success: false,
        message: "This order has been cancelled",
      });
    }

    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(Number(order.amount) * 100),
      currency: "INR",
      receipt: order.orderId,

      notes: {
        mongoOrderId: String(order._id),
        customerId: String(req.customer._id),
      },
    });

    order.razorpayOrderId = razorpayOrder.id;
    await order.save();

    return res.status(200).json({
      success: true,

      razorpayOrder: {
        id: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
      },

      keyId: process.env.RAZORPAY_KEY_ID,

      appOrder: {
        _id: order._id,
        orderId: order.orderId,
        amount: order.amount,
      },
    });
  } catch (error) {
    console.error("Create Razorpay order error:", error);

    return res.status(500).json({
      success: false,
      message:
        error.error?.description ||
        error.message ||
        "Razorpay order create failed",
    });
  }
};

// =====================================
// VERIFY RAZORPAY PAYMENT
// =====================================

exports.verifyRazorpayPayment = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (
      !mongoose.Types.ObjectId.isValid(orderId) ||
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment verification details",
      });
    }

    const existingOrder = await Order.findOne({
      _id: orderId,
      customerId: req.customer._id,
    });

    if (!existingOrder) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (existingOrder.paymentMethod !== "Razorpay") {
      return res.status(400).json({
        success: false,
        message: "Invalid payment method",
      });
    }

    if (existingOrder.razorpayOrderId !== razorpay_order_id) {
      return res.status(400).json({
        success: false,
        message: "Razorpay order mismatch",
      });
    }

    // SIGNATURE VERIFICATION

    const generatedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const receivedBuffer = Buffer.from(razorpay_signature, "utf8");
    const generatedBuffer = Buffer.from(generatedSignature, "utf8");

    const signatureValid =
      receivedBuffer.length === generatedBuffer.length &&
      crypto.timingSafeEqual(generatedBuffer, receivedBuffer);

    if (!signatureValid) {
      if (existingOrder.paymentStatus !== "Paid") {
        existingOrder.paymentStatus = "Failed";
        existingOrder.paymentFailureReason =
          "Invalid payment signature";

        await existingOrder.save();
      }

      return res.status(400).json({
        success: false,
        message: "Payment verification failed",
      });
    }

    let verifiedOrder;
    let alreadyProcessed = false;

    // PAYMENT + STOCK IN ONE DATABASE TRANSACTION

    await session.withTransaction(async () => {
      const order = await Order.findOne({
        _id: orderId,
        customerId: req.customer._id,
      }).session(session);

      if (!order) {
        throw new Error("Order not found");
      }

      if (order.razorpayOrderId !== razorpay_order_id) {
        throw new Error("Razorpay order mismatch");
      }

      // PREVENT DUPLICATE STOCK DEDUCTION

      if (order.paymentStatus === "Paid" && order.stockDeducted) {
        alreadyProcessed = true;
        verifiedOrder = order;
        return;
      }

      if (order.status === "Cancelled") {
        throw new Error("This order has been cancelled");
      }

      // DEDUCT STOCK ONLY AFTER VALID PAYMENT

      await deductOrderStock(order, session);

      order.razorpayPaymentId = razorpay_payment_id;
      order.razorpaySignature = razorpay_signature;

      order.paymentStatus = "Paid";
      order.paidAt = new Date();
      order.status = "Confirmed";

order.paymentFailureReason = "";
order.stockDeducted = true;

// COUPON USAGE ONLY AFTER SUCCESSFUL PAYMENT

if (order.couponId) {
  const coupon = await Coupon.findById(order.couponId).session(session);

  if (coupon) {
    if (!Array.isArray(coupon.usedBy)) {
      coupon.usedBy = [];
    }

    const alreadyUsed = coupon.usedBy.some(
      (entry) =>
        String(entry.customerId) === String(order.customerId)
    );

    if (!alreadyUsed) {
      coupon.usedCount = Number(coupon.usedCount || 0) + 1;

      coupon.usedBy.push({
        customerId: order.customerId,
        orderId: order._id,
        usedAt: new Date(),
      });

      await coupon.save({ session });
    }
  }
}

      await order.save({ session });

      verifiedOrder = order;
    });

    // ALREADY VERIFIED - DO NOT SEND DUPLICATE NOTIFICATIONS

    if (alreadyProcessed) {
      return res.status(200).json({
        success: true,
        message: "Payment was already verified",
        order: verifiedOrder,
      });
    }

    // PAYMENT SUCCESS EMAIL

    if (verifiedOrder.customer?.email) {
      sendEmail({
        to: verifiedOrder.customer.email,
        subject: `Payment Successful | ${verifiedOrder.orderId}`,
        html: orderConfirmationTemplate(verifiedOrder),
      })
        .then(() => {
          console.log("Payment success email sent");
        })
        .catch((emailError) => {
          console.error("Payment email error:", emailError.message);
        });
    }

    // PAYMENT SUCCESS WHATSAPP

    sendOrderPlacedWhatsApp(verifiedOrder)
      .then(() => {
        console.log(
          `Razorpay WhatsApp sent: ${verifiedOrder.orderId}`
        );
      })
      .catch((whatsappError) => {
        console.error(
          `Razorpay WhatsApp error for ${verifiedOrder.orderId}:`,
          whatsappError.message
        );
      });

    return res.status(200).json({
      success: true,
      message: "Payment verified and stock updated successfully",
      order: verifiedOrder,
    });
  } catch (error) {
    console.error("Verify Razorpay payment error:", error);

    return res.status(400).json({
      success: false,
      message: error.message || "Payment verification failed",
    });
  } finally {
    await session.endSession();
  }
};

// =====================================
// MARK RAZORPAY PAYMENT FAILED
// =====================================

exports.markRazorpayPaymentFailed = async (req, res) => {
  try {
    const { orderId, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID",
      });
    }

    const order = await Order.findOne({
      _id: orderId,
      customerId: req.customer._id,
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.paymentStatus !== "Paid") {
      order.paymentStatus = "Failed";

      order.paymentFailureReason = String(
        reason || "Payment failed"
      ).slice(0, 500);

      await order.save();
    }

    return res.status(200).json({
      success: true,
      message: "Payment failure recorded",
    });
  } catch (error) {
    console.error("Payment failure update error:", error);

    return res.status(500).json({
      success: false,
      message: "Payment failure update failed",
      error: error.message,
    });
  }
};

// =====================================
// CUSTOMER ORDERS
// =====================================

exports.getCustomerOrders = async (req, res) => {
  try {
    const orders = await Order.find({
      customerId: req.customer._id,
    })
      .populate("couponId", "code discountType discountValue")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      orders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Customer orders fetch failed",
      error: error.message,
    });
  }
};

// =====================================
// CUSTOMER CANCEL ORDER
// =====================================

exports.cancelCustomerOrder = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    let cancelledOrder;

    await session.withTransaction(async () => {
      const order = await Order.findOne({
        _id: req.params.id,
        customerId: req.customer._id,
      }).session(session);

      if (!order) {
        throw new Error("Order not found");
      }

      if (!["Pending", "Confirmed"].includes(order.status)) {
        throw new Error("This order cannot be cancelled now");
      }

      // RESTORE STOCK IF IT WAS ALREADY DEDUCTED

      await restoreOrderStock(order, session);

      order.status = "Cancelled";

      await order.save({ session });

      cancelledOrder = order;
    });

    return res.status(200).json({
      success: true,
      message: "Order cancelled successfully. Stock restored if applicable.",
      order: cancelledOrder,
    });
  } catch (error) {
    return res.status(
      error.message === "Order not found" ? 404 : 400
    ).json({
      success: false,
      message: error.message || "Order cancellation failed",
    });
  } finally {
    await session.endSession();
  }
};

// =====================================
// ADMIN GET ALL ORDERS
// =====================================

exports.getOrders = async (req, res) => {
  try {
    const orders = await Order.find()
      .populate("couponId", "code discountType discountValue")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      orders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Orders fetch failed",
      error: error.message,
    });
  }
};

// =====================================
// GET SINGLE ORDER
// =====================================

exports.getOrderById = async (req, res) => {
  try {
    const order = await Order.findOne({
      orderId: req.params.orderId,
    }).populate("couponId", "code discountType discountValue");

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    return res.status(200).json({
      success: true,
      order,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Order fetch failed",
      error: error.message,
    });
  }
};

// =====================================
// ADMIN UPDATE ORDER STATUS
// =====================================

exports.updateOrderStatus = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const allowedStatuses = [
      "Pending",
      "Confirmed",
      "Shipped",
      "Delivered",
      "Cancelled",
    ];

    if (!allowedStatuses.includes(req.body.status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order status",
      });
    }

    let updatedOrder;

    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session);

      if (!order) {
        throw new Error("Order not found");
      }

      // PREVENT ADMIN FROM CONFIRMING UNPAID RAZORPAY ORDERS

      if (
        ["Confirmed", "Shipped", "Delivered"].includes(req.body.status) &&
        order.paymentStatus !== "Paid"
      ) {
        throw new Error(
          "Cannot confirm or ship an order before successful Razorpay payment"
        );
      }

      if (req.body.status === "Cancelled") {
        await restoreOrderStock(order, session);
      }

      order.status = req.body.status;

      await order.save({ session });

      updatedOrder = order;
    });

    return res.status(200).json({
      success: true,
      message: "Order status updated",
      order: updatedOrder,
    });
  } catch (error) {
    return res.status(
      error.message === "Order not found" ? 404 : 400
    ).json({
      success: false,
      message: error.message || "Order update failed",
    });
  } finally {
    await session.endSession();
  }
};

// =====================================
// ADMIN DELETE ORDER
// =====================================

exports.deleteOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // DO NOT DELETE AN ACTIVE PAID ORDER.
    // CANCEL IT FIRST SO STOCK RESTORATION CAN BE HANDLED.

    if (order.stockDeducted) {
      return res.status(400).json({
        success: false,
        message: "Please cancel this order before deleting it.",
      });
    }

    await Order.findByIdAndDelete(req.params.id);

    return res.status(200).json({
      success: true,
      message: "Order deleted successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Order delete failed",
      error: error.message,
    });
  }
};

// =====================================
// INVOICE DOWNLOAD
// =====================================

exports.downloadInvoice = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findOne({
      orderId,
      customerId: req.customer._id,
    }).lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // INVOICE ONLY AFTER SUCCESSFUL PAYMENT

    if (
      order.paymentMethod === "Razorpay" &&
      order.paymentStatus !== "Paid"
    ) {
      return res.status(400).json({
        success: false,
        message: "Invoice is available only after successful payment",
      });
    }

    generateInvoicePdf(order, res);
  } catch (error) {
    console.error("Invoice download error:", error);

    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: "Invoice generation failed",
        error: error.message,
      });
    }

    res.end();
  }
};
