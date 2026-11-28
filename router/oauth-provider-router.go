package router

import (
	"net/http"

	"github.com/QuantumNous/new-api/controller"
	"github.com/QuantumNous/new-api/middleware"

	"github.com/gin-gonic/gin"
)

// registerOAuthProviderRoutes mounts the OAuth 2.0 / OIDC provider endpoints
// directly on the engine (not under /api). These are standard OAuth endpoints
// used by external applications.
func registerOAuthProviderRoutes(router *gin.Engine) {
	// OAuth routes are registered before the relay's global CORS middleware.
	// Bearer-token browser calls need CORS here; cookies are never credentialed.
	cors := func(c *gin.Context) {
		c.Header("Access-Control-Allow-Origin", "*")
		c.Header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type")
		c.Header("Access-Control-Expose-Headers", "X-Request-Id, Retry-After, WWW-Authenticate")
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
	oauth := router.Group("/oauth", cors)
	oauth.OPTIONS("/*path")
	rateLimit := middleware.GlobalAPIRateLimit()

	// Authorization endpoint: must attempt session authentication but not
	// require it (unauthenticated users are redirected to sign-in).
	// TryUserAuth reads the Bearer token used by the dashboard SPA; the cookie
	// fallback covers the external browser navigation that starts the flow.
	authorizeGroup := oauth.Group("")
	authorizeGroup.Use(rateLimit, middleware.TryUserAuth(), middleware.TryOAuthSessionAuth())
	{
		authorizeGroup.GET("/authorize", controller.OAuthAuthorize)
		authorizeGroup.POST("/authorize", controller.OAuthAuthorizeConsent)
		authorizeGroup.GET("/consent/context", controller.OAuthConsentContext)
	}

	// Token, introspect, and revoke endpoints require client authentication and
	// do not use dashboard session middleware. Logout additionally reads the
	// browser session cookie so it can revoke the caller's own tokens when no
	// verified id_token_hint is supplied.
	oauth.POST("/token", rateLimit, controller.OAuthToken)
	oauth.POST("/introspect", rateLimit, controller.OAuthIntrospect)
	oauth.POST("/revoke", rateLimit, controller.OAuthRevoke)
	oauth.POST("/logout", rateLimit, middleware.TryOAuthSessionAuth(), controller.OAuthLogout)
	oauth.GET("/logout", rateLimit, middleware.TryOAuthSessionAuth(), controller.OAuthLogout)

	// UserInfo requires a valid access token.
	oauth.GET("/userinfo", rateLimit, controller.OAuthUserInfo)
	oauth.GET("/wallet", rateLimit, controller.OAuthAppWallet)
	oauth.GET("/orders", rateLimit, controller.OAuthAppOrderList)
	oauth.GET("/orders/:order_id", rateLimit, controller.OAuthAppOrder)

	// Top-up checkout requires a valid access token with the api:write scope.
	oauth.POST("/topup/checkout", rateLimit, controller.OAuthTopupCheckout)
	oauth.POST("/topup/preview", rateLimit, controller.OAuthAppTopupPreview)

	// App-scoped purchase endpoints. Reads require api:read; checkouts require
	// api:write, both enforced by the handlers from the access token.
	oauth.GET("/subscription/plans", rateLimit, controller.OAuthSubscriptionPlans)
	oauth.POST("/subscription/checkout", rateLimit, controller.OAuthSubscriptionCheckout)
	oauth.GET("/products", rateLimit, controller.OAuthProductList)
	oauth.POST("/products/checkout", rateLimit, controller.OAuthProductCheckout)
	// Gin requires the same wildcard name at the shared first path segment.
	// Preserve the SDK's kind/id URL alongside the canonical single-id route.
	oauth.GET("/orders/:order_id/:legacy_order_id", rateLimit, func(c *gin.Context) {
		kind, orderID := c.Param("order_id"), c.Param("legacy_order_id")
		c.Params = gin.Params{{Key: "kind", Value: kind}, {Key: "order_id", Value: orderID}}
		controller.OAuthOrderStatus(c)
	})

	// Logs list requires a valid access token with the api:read scope.
	oauth.GET("/logs", rateLimit, controller.OAuthLogsList)

	// Pricing requires a valid access token with the api:read scope.
	oauth.GET("/pricing", rateLimit, controller.OAuthPricing)

	// Payment methods requires a valid access token with the api:read scope.
	oauth.GET("/payment/methods", rateLimit, controller.OAuthPaymentMethods)

	// OIDC discovery and JWKS.
	router.GET("/.well-known/openid-configuration", cors, controller.OAuthDiscovery)
	oauth.GET("/jwks", controller.OAuthJWKS)

	// Health endpoint returns 200 for load balancers.
	oauth.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
}
