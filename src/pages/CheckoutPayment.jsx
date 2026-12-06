
import { useEffect, useRef, useState } from "react";
import {
  FiArrowLeft,
  FiCheckCircle,
  FiCreditCard,
  FiLock,
  FiTruck,
} from "react-icons/fi";
import { useNavigate } from "react-router-dom";

import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import Container from "../components/Container";
import CouponBox from "../components/CouponBox";
import CheckoutStepper from "../components/CheckoutStepper";

import { useCart } from "../context/CartContext";
import { useCustomer } from "../context/CustomerContext";

import {
  createOrder,
  createRazorpayOrder,
  verifyRazorpayPayment,
  markRazorpayPaymentFailed,
} from "../services/orderService";

// =====================================
// LOAD RAZORPAY CHECKOUT SCRIPT
// =====================================

const loadRazorpayScript = () => {
  return new Promise((resolve) => {
    if (window.Razorpay) {
      resolve(true);
      return;
    }

    const script = document.createElement("script");

    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;

    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);

    document.body.appendChild(script);
  });
};

function CheckoutPayment() {
  const navigate = useNavigate();

  const {
    cartItems,
    cartTotal,
    discountAmount,
    finalTotal,
    appliedCoupon,
    clearCart,
  } = useCart();

  const {
    token,
    isLoggedIn,
    authLoading,
    selectedCheckoutAddress,
    addressesLoading,
    loadAddresses,
  } = useCustomer();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [paymentMessage, setPaymentMessage] = useState("");

  const orderSuccessRedirecting = useRef(false);
  const paymentStarted = useRef(false);
  const paymentCompleted = useRef(false);
  const failureRecorded = useRef(false);

  // =====================================
  // ORDER SUCCESS
  // =====================================

  const openOrderSuccess = (order) => {
    if (!order?.orderId) {
      throw new Error("Order ID missing in server response");
    }

    orderSuccessRedirecting.current = true;

    clearCart();

    navigate(`/order-success/${order.orderId}`, {
      replace: true,
      state: {
        order,
        paymentMethod: "Razorpay",
      },
    });
  };

  // =====================================
  // RECORD PAYMENT FAILURE
  // =====================================

  const recordPaymentFailure = async (orderId, reason) => {
    if (!orderId || failureRecorded.current || paymentCompleted.current) {
      return;
    }

    failureRecorded.current = true;

    try {
      await markRazorpayPaymentFailed(
        {
          orderId,
          reason: reason || "Payment cancelled or failed",
        },
        token
      );
    } catch (failureError) {
      console.error(
        "Payment failure recording error:",
        failureError.response?.data || failureError.message
      );
    }
  };

  // =====================================
  // AUTH / ADDRESS CHECK
  // =====================================

  useEffect(() => {
    if (authLoading) return;

    if (!isLoggedIn || !token) {
      navigate("/login", {
        replace: true,
        state: {
          from: "/checkout/payment",
        },
      });

      return;
    }

    if (
      cartItems.length === 0 &&
      !orderSuccessRedirecting.current
    ) {
      navigate("/cart", {
        replace: true,
      });

      return;
    }

    loadAddresses();
  }, [
    authLoading,
    isLoggedIn,
    token,
    cartItems.length,
    navigate,
    loadAddresses,
  ]);

  // =====================================
  // CHECK SELECTED ADDRESS
  // =====================================

  useEffect(() => {
    if (
      !authLoading &&
      isLoggedIn &&
      !addressesLoading &&
      !selectedCheckoutAddress
    ) {
      navigate("/checkout/address", {
        replace: true,
      });
    }
  }, [
    authLoading,
    isLoggedIn,
    addressesLoading,
    selectedCheckoutAddress,
    navigate,
  ]);

  // =====================================
  // RAZORPAY PAYMENT
  // =====================================

  const placeOrder = async () => {
    if (paymentStarted.current || loading) return;

    if (!isLoggedIn || !token) {
      navigate("/login", {
        state: {
          from: "/checkout/payment",
        },
      });

      return;
    }

    if (!selectedCheckoutAddress) {
      navigate("/checkout/address");
      return;
    }

    if (cartItems.length === 0) {
      navigate("/cart", {
        replace: true,
      });

      return;
    }

    paymentStarted.current = true;

    try {
      setLoading(true);
      setError("");
      setPaymentMessage("");

      // =====================================
      // LOAD RAZORPAY SCRIPT
      // =====================================

      const scriptLoaded = await loadRazorpayScript();

      if (!scriptLoaded) {
        throw new Error(
          "Razorpay checkout load nahi hua. Please try again."
        );
      }

      // =====================================
      // ORDER DATA
      // =====================================

      const orderData = {
        customer: {
          name: selectedCheckoutAddress.name.trim(),
          phone: selectedCheckoutAddress.phone.trim(),
          email: (selectedCheckoutAddress.email || "").trim(),
        },

        address: {
          house: `${selectedCheckoutAddress.house}, ${
            selectedCheckoutAddress.area
          }${
            selectedCheckoutAddress.landmark
              ? `, ${selectedCheckoutAddress.landmark}`
              : ""
          }`,

          city: selectedCheckoutAddress.city.trim(),
          state: selectedCheckoutAddress.state.trim(),
          pincode: selectedCheckoutAddress.pincode.trim(),
        },

        items: cartItems.map((item) => ({
          productId: item._id || item.id,
          name: item.name,
          image: item.image,
          price: Number(item.price || 0),
          qty: Number(item.qty || 1),
          selectedSize: item.selectedSize || "Free Size",
        })),

        subtotal: Number(cartTotal || 0),
        discountAmount: Number(discountAmount || 0),
        amount: Number(finalTotal || 0),

        couponCode: appliedCoupon?.coupon?.code || "",
        couponId: appliedCoupon?.coupon?._id || null,

        paymentMethod: "Razorpay",

        customerAddressId:
          selectedCheckoutAddress._id ||
          selectedCheckoutAddress.id,
      };

      // =====================================
      // CREATE APP ORDER
      // =====================================

      const orderResponse = await createOrder(orderData, token);

      if (!orderResponse?.success || !orderResponse?.order?._id) {
        throw new Error(
          orderResponse?.message || "Order creation failed"
        );
      }

      const appOrder = orderResponse.order;

      // =====================================
      // CREATE RAZORPAY ORDER
      // =====================================

      const razorpayResponse = await createRazorpayOrder(
        appOrder._id,
        token
      );

      if (
        !razorpayResponse?.success ||
        !razorpayResponse?.razorpayOrder?.id ||
        !razorpayResponse?.keyId
      ) {
        throw new Error(
          razorpayResponse?.message ||
            "Razorpay order creation failed"
        );
      }

      const razorpayOrder = razorpayResponse.razorpayOrder;

      // Reset refs for this payment attempt
      paymentCompleted.current = false;
      failureRecorded.current = false;

      // =====================================
      // RAZORPAY OPTIONS
      // =====================================

      const options = {
        key: razorpayResponse.keyId,

        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency || "INR",

        name: "Parikta Fashion",
        description: "Premium Designer Fashion",

        order_id: razorpayOrder.id,

        prefill: {
          name: selectedCheckoutAddress.name || "",
          email: selectedCheckoutAddress.email || "",
          contact: selectedCheckoutAddress.phone || "",
        },

        notes: {
          appOrderId: appOrder._id,
          orderId: appOrder.orderId,
        },

        theme: {
          color: "#9A3F4D",
        },

        // =====================================
        // PAYMENT SUCCESS HANDLER
        // =====================================

        handler: async (paymentResponse) => {
          paymentCompleted.current = true;

          setLoading(true);
          setError("");
          setPaymentMessage("Verifying your payment...");

          try {
            const verificationResponse =
              await verifyRazorpayPayment(
                {
                  orderId: appOrder._id,

                  razorpay_order_id:
                    paymentResponse.razorpay_order_id,

                  razorpay_payment_id:
                    paymentResponse.razorpay_payment_id,

                  razorpay_signature:
                    paymentResponse.razorpay_signature,
                },
                token
              );

            if (!verificationResponse?.success) {
              throw new Error(
                verificationResponse?.message ||
                  "Payment verification failed"
              );
            }

            if (
              verificationResponse.order?.paymentStatus !== "Paid"
            ) {
              throw new Error(
                "Payment verification is not complete. Please contact support."
              );
            }

            openOrderSuccess(verificationResponse.order);
          } catch (verificationError) {
            console.error(
              "Razorpay verification error:",
              verificationError.response?.data ||
                verificationError.message
            );

            setError(
              verificationError.response?.data?.message ||
                verificationError.message ||
                "Payment verification failed. Please contact support."
            );

            setPaymentMessage(
              "Payment verification could not be completed. Please do not pay again until the payment status is checked."
            );
          } finally {
            setLoading(false);
          }
        },

        // =====================================
        // MODAL DISMISS
        // =====================================

        modal: {
          ondismiss: async () => {
            if (!paymentCompleted.current) {
              await recordPaymentFailure(
                appOrder._id,
                "Customer closed Razorpay payment window"
              );

              setError(
                "Payment cancelled. Your order has not been confirmed."
              );
            }

            paymentStarted.current = false;
            setLoading(false);
          },
        },
      };

      // =====================================
      // OPEN RAZORPAY
      // =====================================

      const razorpayInstance = new window.Razorpay(options);

      razorpayInstance.on("payment.failed", async (response) => {
        paymentCompleted.current = false;

        const failureReason =
          response?.error?.description ||
          response?.error?.reason ||
          "Razorpay payment failed";

        await recordPaymentFailure(
          appOrder._id,
          failureReason
        );

        setError(failureReason);
        setLoading(false);
        paymentStarted.current = false;
      });

      razorpayInstance.open();
      setLoading(false);
    } catch (orderError) {
      console.error(
        "Order place error:",
        orderError.response?.data || orderError
      );

      setError(
        orderError.response?.data?.message ||
          orderError.message ||
          "Server error. Order place nahi hua."
      );

      setLoading(false);
      paymentStarted.current = false;
    }
  };

  // =====================================
  // NO ADDRESS
  // =====================================

  if (!selectedCheckoutAddress) {
    return null;
  }

  return (
    <>
      <Navbar />

      <main className="min-h-screen bg-[#f7f2ee] pb-36 pt-4 sm:pt-6 md:pb-14 md:pt-10">
        <Container>
          <div className="mx-auto max-w-6xl">

            {/* HEADER */}

            <div className="mb-5 grid grid-cols-[44px_1fr_44px] items-center gap-2 sm:mb-7">
              <button
                type="button"
                onClick={() => navigate("/checkout/address")}
                className="flex h-11 w-11 items-center justify-center rounded-full border border-[#eadbd4] bg-white text-[#5B3B32]"
              >
                <FiArrowLeft size={21} />
              </button>

              <div className="min-w-0 text-center">
                <h1 className="heading-font text-[2rem] leading-tight text-[#5B3B32] sm:text-3xl md:text-4xl">
                  Payment
                </h1>

                <p className="mt-1 text-[10px] font-semibold tracking-[0.16em] text-[#BFA996] sm:text-xs">
                  STEP 3 OF 3
                </p>
              </div>

              <div className="h-11 w-11" />
            </div>

            {/* STEPPER */}

            <div className="mx-auto mb-6 max-w-xl rounded-2xl border border-[#eadbd4] bg-[#fffaf7] p-4 sm:mb-8 sm:p-5">
              <CheckoutStepper activeStep="payment" />
            </div>

            {/* MAIN GRID */}

            <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-7">

              {/* LEFT */}

              <section className="min-w-0 space-y-5">

                {/* ADDRESS */}

                <div className="rounded-[26px] border border-[#eadbd4] bg-[#fffaf7] p-4 shadow-sm sm:p-5 md:rounded-3xl md:p-7">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <p className="text-xs font-semibold tracking-[0.18em] text-[#BFA996]">
                        DELIVER TO
                      </p>

                      <h2 className="heading-font mt-1 text-3xl text-[#5B3B32]">
                        {selectedCheckoutAddress.name}
                      </h2>
                    </div>

                    <button
                      type="button"
                      onClick={() => navigate("/checkout/address")}
                      className="font-bold text-[#9A3F4D]"
                    >
                      Change
                    </button>
                  </div>

                  <p className="mt-4 leading-6 text-[#75635c]">
                    {selectedCheckoutAddress.house},{" "}
                    {selectedCheckoutAddress.area}
                    {selectedCheckoutAddress.landmark
                      ? `, ${selectedCheckoutAddress.landmark}`
                      : ""}
                    <br />
                    {selectedCheckoutAddress.city},{" "}
                    {selectedCheckoutAddress.state} -{" "}
                    {selectedCheckoutAddress.pincode}
                  </p>

                  <p className="mt-2 font-semibold text-[#5B3B32]">
                    Mobile: {selectedCheckoutAddress.phone}
                  </p>
                </div>

                {/* PAYMENT METHOD */}

                <div className="rounded-[26px] border border-[#eadbd4] bg-[#fffaf7] p-4 shadow-sm sm:p-5 md:rounded-3xl md:p-7">
                  <p className="text-xs font-semibold tracking-[0.18em] text-[#BFA996]">
                    PAYMENT METHOD
                  </p>

                  <h2 className="heading-font mt-1 text-3xl text-[#5B3B32]">
                    Pay via Razorpay
                  </h2>

                  {error && (
                    <div className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
                      {error}
                    </div>
                  )}

                  {paymentMessage && (
                    <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">
                      {paymentMessage}
                    </div>
                  )}

                  <div className="mt-6 rounded-2xl border border-[#9A3F4D] bg-[#FDEAE6]/70 p-5">
                    <div className="flex items-center gap-3">
                      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-[#9A3F4D] shadow-sm">
                        <FiCreditCard size={20} />
                      </div>

                      <div>
                        <h3 className="font-bold text-[#5B3B32]">
                          Razorpay Secure Payment
                        </h3>

                        <p className="mt-1 text-sm text-[#75635c]">
                          UPI, Google Pay, PhonePe, Paytm, Cards and Net Banking
                        </p>
                      </div>
                    </div>

                    <div className="mt-6 text-center">
                      <p className="text-xs font-semibold tracking-[0.16em] text-[#BFA996]">
                        AMOUNT TO PAY
                      </p>

                      <p className="mt-1 text-3xl font-bold text-[#9A3F4D]">
                        ₹
                        {Number(finalTotal || 0).toLocaleString("en-IN")}
                      </p>
                    </div>

                    <div className="mt-6 rounded-xl bg-white px-4 py-4 text-center">
                      <p className="text-sm font-semibold text-[#5B3B32]">
                        Secure checkout with Razorpay
                      </p>

                      <p className="mt-1 text-xs leading-5 text-[#75635c]">
                        Click the payment button to open Razorpay's secure payment window.
                      </p>
                    </div>
                  </div>

                  {/* SECURITY FEATURES */}

                  <div className="mt-6 grid grid-cols-3 gap-2">
                    <div className="rounded-xl bg-[#FDEAE6] p-3 text-center">
                      <FiLock className="mx-auto text-[#9A3F4D]" />
                      <p className="mt-2 text-[10px] font-semibold text-[#5B3B32]">
                        Secure Payment
                      </p>
                    </div>

                    <div className="rounded-xl bg-[#FDEAE6] p-3 text-center">
                      <FiTruck className="mx-auto text-[#9A3F4D]" />
                      <p className="mt-2 text-[10px] font-semibold text-[#5B3B32]">
                        Free Delivery
                      </p>
                    </div>

                    <div className="rounded-xl bg-[#FDEAE6] p-3 text-center">
                      <FiCheckCircle className="mx-auto text-[#9A3F4D]" />
                      <p className="mt-2 text-[10px] font-semibold text-[#5B3B32]">
                        Easy Returns
                      </p>
                    </div>
                  </div>
                </div>
              </section>

              {/* ORDER SUMMARY */}

              <aside className="min-w-0 rounded-[26px] border border-[#eadbd4] bg-[#fffaf7] p-4 shadow-sm sm:p-6 md:rounded-3xl lg:sticky lg:top-28">
                <h2 className="heading-font text-3xl text-[#5B3B32]">
                  Order Summary
                </h2>

                <div className="mt-5">
                  <CouponBox />
                </div>

                <div className="mt-6 max-h-80 space-y-4 overflow-y-auto pr-1">
                  {cartItems.map((item) => (
                    <div
                      key={
                        item.cartItemId ||
                        `${item._id || item.id}-${item.selectedSize || "Free Size"}`
                      }
                      className="flex min-w-0 gap-3 border-b border-[#eadbd4] pb-4"
                    >
                      <img
                        src={item.image}
                        alt={item.name}
                        className="h-20 w-16 rounded-lg bg-[#FDEAE6] object-cover object-top"
                      />

                      <div className="min-w-0 flex-1">
                        <h3 className="line-clamp-2 break-words font-bold text-[#5B3B32]">
                          {item.name}
                        </h3>

                        <p className="mt-1 text-xs text-[#75635c]">
                          Size: {item.selectedSize || "Free Size"}
                          {" • "}
                          Qty: {item.qty || 1}
                        </p>

                        <p className="mt-1 font-bold text-[#9A3F4D]">
                          ₹
                          {(
                            Number(item.price || 0) *
                            Number(item.qty || 1)
                          ).toLocaleString("en-IN")}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>

                {/* TOTALS */}

                <div className="mt-6 space-y-3 text-[#5B3B32]">
                  <div className="flex justify-between">
                    <span>Subtotal</span>
                    <span>
                      ₹{Number(cartTotal || 0).toLocaleString("en-IN")}
                    </span>
                  </div>

                  {discountAmount > 0 && (
                    <div className="flex justify-between font-semibold text-green-700">
                      <span>Coupon Discount</span>
                      <span>
                        -₹
                        {Number(discountAmount).toLocaleString("en-IN")}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between">
                    <span>Delivery</span>
                    <span className="font-bold text-green-600">
                      Free
                    </span>
                  </div>

                  <div className="flex justify-between border-t border-[#eadbd4] pt-4 text-xl font-bold">
                    <span>Total</span>
                    <span>
                      ₹{Number(finalTotal || 0).toLocaleString("en-IN")}
                    </span>
                  </div>
                </div>

                {/* DESKTOP PAY BUTTON */}

                <button
                  type="button"
                  onClick={placeOrder}
                  disabled={loading}
                  className="mt-6 hidden w-full rounded-xl bg-[#9A3F4D] py-4 font-bold text-white disabled:opacity-60 lg:block"
                >
                  {loading
                    ? "PLEASE WAIT..."
                    : `PAY ₹${Number(finalTotal || 0).toLocaleString("en-IN")}`}
                </button>
              </aside>
            </div>
          </div>
        </Container>
      </main>

      {/* MOBILE BOTTOM BUTTON */}

      <div className="fixed bottom-16 left-0 right-0 z-50 border-t border-[#eadbd4] bg-[#fffaf7]/96 px-3 pb-[calc(10px+env(safe-area-inset-bottom))] pt-3 shadow-[0_-8px_24px_rgba(91,59,50,0.12)] backdrop-blur-md lg:hidden">
        <div className="mx-auto grid max-w-xl grid-cols-[auto_1fr] items-center gap-2.5">
          <div className="min-w-[88px]">
            <p className="text-[8px] font-semibold tracking-[0.13em] text-[#8b746b]">
              TOTAL
            </p>

            <p className="text-base font-bold text-[#9A3F4D]">
              ₹{Number(finalTotal || 0).toLocaleString("en-IN")}
            </p>
          </div>

          <button
            type="button"
            onClick={placeOrder}
            disabled={loading}
            className="min-h-12 min-w-0 rounded-xl bg-[#9A3F4D] px-3 py-3 text-[11px] font-bold text-white active:scale-[0.98] disabled:opacity-60 sm:text-sm"
          >
            {loading ? "PLEASE WAIT..." : "PAY VIA RAZORPAY"}
          </button>
        </div>
      </div>

      <Footer />
    </>
  );
}

export default CheckoutPayment;
