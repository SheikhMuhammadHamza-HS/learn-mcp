import alphaCredit from "../policies/alpha/credit-terms.md?raw";
import alphaDiscounts from "../policies/alpha/discounts.md?raw";
import alphaReturns from "../policies/alpha/returns.md?raw";
import betaCredit from "../policies/beta/credit-terms.md?raw";
import betaDiscounts from "../policies/beta/discounts.md?raw";
import betaReturns from "../policies/beta/returns.md?raw";

/** The policy files npm run embed loads, for tests (no file system in the Workers runtime). */
export const POLICY_FILES = [
  { folder: "alpha", documentId: "credit-terms", text: alphaCredit },
  { folder: "alpha", documentId: "discounts", text: alphaDiscounts },
  { folder: "alpha", documentId: "returns", text: alphaReturns },
  { folder: "beta", documentId: "credit-terms", text: betaCredit },
  { folder: "beta", documentId: "discounts", text: betaDiscounts },
  { folder: "beta", documentId: "returns", text: betaReturns },
];
