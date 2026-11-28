package controller

import (
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/sdk"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSDKDatabaseContracts(t *testing.T) {
	db, dialect := openTaskDialectDatabase(t, &model.User{}, &model.OAuthApp{}, &model.Option{}, &model.Ability{}, &model.TopUp{}, &model.SubscriptionOrder{}, &model.AppProductOrder{})
	oldDB, oldLogDB, oldRedis := model.DB, model.LOG_DB, common.RedisEnabled
	oldMain, oldLog := common.MainDatabaseType(), common.LogDatabaseType()
	model.DB, model.LOG_DB, common.RedisEnabled = db, db, false
	common.SetDatabaseTypes(dialect, dialect)
	t.Cleanup(func() {
		model.DB, model.LOG_DB, common.RedisEnabled = oldDB, oldLogDB, oldRedis
		common.SetDatabaseTypes(oldMain, oldLog)
	})
	user := model.User{Username: "sdk-user", Status: common.UserStatusEnabled, Group: "default", AuthVersion: 1}
	require.NoError(t, db.Create(&user).Error)
	app := model.OAuthApp{Name: "SDK App", ClientID: "sdk-client", Status: model.OAuthAppStatusEnabled, CreatedBy: user.Id}
	require.NoError(t, app.SetRedirectURIs([]string{"https://app.example/callback"}))
	require.NoError(t, app.SetScopes([]string{"openid", "api:read", "api:write"}))
	require.NoError(t, db.Create(&app).Error)
	token, _, err := service.IssueOAuthAccessToken(user.Id, app.ClientID, "openid api:read")
	require.NoError(t, err)

	t.Run("order status is restricted to both user and app", func(t *testing.T) {
		for _, kind := range []string{"topup", "subscription", "product"} {
			for index, owner := range []struct{ user, app int }{{user.Id, app.Id}, {user.Id + 1, app.Id}, {user.Id, app.Id + 1}} {
				trade := fmt.Sprintf("sdk-%s-%d", kind, index)
				var order any
				switch kind {
				case "topup":
					order = &model.TopUp{UserId: owner.user, AppId: owner.app, TradeNo: trade, Status: "success", CompleteTime: 123}
				case "subscription":
					order = &model.SubscriptionOrder{UserId: owner.user, AppId: owner.app, TradeNo: trade, Status: "success", CompleteTime: 123, ProviderPayload: "secret"}
				case "product":
					order = &model.AppProductOrder{UserId: owner.user, AppId: owner.app, TradeNo: trade, Status: "success", CompleteTime: 123, ProviderPayload: "secret"}
				}
				require.NoError(t, db.Create(order).Error)
				c, recorder := newOAuthPurchaseContext(t, http.MethodGet, "/oauth/orders/"+kind+"/"+trade, token, "")
				c.Params = gin.Params{{Key: "kind", Value: kind}, {Key: "order_id", Value: trade}}
				OAuthOrderStatus(c)
				if index != 0 {
					assert.Equal(t, http.StatusNotFound, recorder.Code)
					continue
				}
				assert.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
				assert.JSONEq(t, fmt.Sprintf(`{"order_id":%q,"kind":%q,"status":"success","completed_at":123}`, trade, kind), recorder.Body.String())
				assert.Equal(t, "private, no-store", recorder.Header().Get("Cache-Control"))
				assert.NotContains(t, recorder.Body.String(), "secret")
			}
		}
		limited, _, err := service.IssueOAuthAccessToken(user.Id, app.ClientID, "openid")
		require.NoError(t, err)
		c, recorder := newOAuthPurchaseContext(t, http.MethodGet, "/oauth/orders/topup/sdk-topup-0", limited, "")
		c.Params = gin.Params{{Key: "kind", Value: "topup"}, {Key: "order_id", Value: "sdk-topup-0"}}
		OAuthOrderStatus(c)
		assert.Equal(t, http.StatusForbidden, recorder.Code)
	})

}

func TestSDKCapabilities(t *testing.T) {
	oldDB, oldLogDB, oldRedis := model.DB, model.LOG_DB, common.RedisEnabled
	oldMain, oldLog := common.MainDatabaseType(), common.LogDatabaseType()
	t.Cleanup(func() {
		model.DB, model.LOG_DB, common.RedisEnabled = oldDB, oldLogDB, oldRedis
		common.SetDatabaseTypes(oldMain, oldLog)
	})
	db := setupModelListControllerTestDB(t)
	previous := jsplugin.DefaultRegistry
	jsplugin.DefaultRegistry = jsplugin.NewRegistry()
	t.Cleanup(func() { jsplugin.DefaultRegistry = previous })
	require.NoError(t, db.Create(&model.Ability{Group: "default", Model: "sdk-visible", ChannelId: 1, Enabled: true}).Error)
	require.NoError(t, db.Create(&model.Ability{Group: "private", Model: "sdk-hidden", ChannelId: 2, Enabled: true}).Error)
	clientID := ""
	read := func(limit map[string]bool) map[string]any {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		common.SetContextKey(c, constant.ContextKeyUserGroup, "default")
		common.SetContextKey(c, constant.ContextKeyOAuthAppClientID, clientID)
		if limit != nil {
			common.SetContextKey(c, constant.ContextKeyTokenModelLimitEnabled, true)
			common.SetContextKey(c, constant.ContextKeyTokenModelLimit, limit)
		}
		SDKCapabilities(c)
		require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
		var result map[string]any
		require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &result))
		assert.NotContains(t, recorder.Body.String(), "sdk-hidden")
		assert.NotContains(t, recorder.Body.String(), "buildSubmitRequest")
		return result
	}
	before := read(nil)
	const source = `export const meta={apiVersion:1,key:"sdk-test",name:"SDK test",version:"1.0.0",author:{name:"Test"},models:["sdk-visible","sdk-hidden"],fetchMode:"per_task"};
export function buildSubmitRequest(){return {url:"https://example.com"};}
export function parseSubmitResponse(){return {taskId:"job"};}
export function buildQueryRequest(){return {url:"https://example.com"};}
export function parseTaskResult(){return {status:"SUCCESS"};}`
	_, err := jsplugin.DefaultRegistry.RegisterFactory(source, jsplugin.Options{})
	require.NoError(t, err)
	after := read(nil)
	assert.Greater(t, after["generation"].(float64), before["generation"].(float64))
	plugins := after["plugins"].([]any)
	require.Len(t, plugins, 1)
	assert.Equal(t, []any{"sdk-visible"}, plugins[0].(map[string]any)["models"])
	assert.Empty(t, read(map[string]bool{"different": true})["plugins"])
	jsplugin.DefaultRegistry.SetDisabledFactoryKeys([]string{"sdk-test"})
	assert.Empty(t, read(nil)["plugins"])
	jsplugin.DefaultRegistry.SetDisabledFactoryKeys(nil)
	assert.Len(t, read(nil)["plugins"], 1)
	require.NoError(t, db.AutoMigrate(&model.OAuthApp{}))
	app := model.OAuthApp{Name: "SDK restricted app", ClientID: "sdk-restricted", Status: model.OAuthAppStatusEnabled}
	require.NoError(t, app.SetAIModelWhitelist([]string{"different"}))
	require.NoError(t, db.Create(&app).Error)
	clientID = app.ClientID
	assert.Empty(t, read(nil)["models"])
	assert.Empty(t, read(nil)["plugins"])
}

func TestSDKStaticAssets(t *testing.T) {
	handler := sdk.Handler()
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodGet, "/sdk/", http.StatusOK},
		{http.MethodHead, "/sdk/guide.md", http.StatusOK},
		{http.MethodGet, "/sdk/releases/", http.StatusNotFound},
		{http.MethodGet, "/sdk/releases/../embed.txt", http.StatusNotFound},
		{http.MethodGet, "/sdk/embed.txt", http.StatusNotFound},
		{http.MethodPost, "/sdk/guide.md", http.StatusMethodNotAllowed},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, httptest.NewRequest(tc.method, tc.path, nil))
			assert.Equal(t, tc.status, recorder.Code)
			assert.Equal(t, "*", recorder.Header().Get("Access-Control-Allow-Origin"))
			assert.Equal(t, "nosniff", recorder.Header().Get("X-Content-Type-Options"))
			if tc.method == http.MethodHead {
				assert.Empty(t, recorder.Body.String())
			}
		})
	}
	t.Run("built releases are downloadable and match the manifest", func(t *testing.T) {
		server := httptest.NewServer(handler)
		defer server.Close()
		response, err := server.Client().Get(server.URL + "/sdk/manifest.json")
		require.NoError(t, err)
		defer response.Body.Close()
		if response.StatusCode == http.StatusServiceUnavailable {
			t.Skip("SDK release download verification requires bun run --cwd sdk build")
		}
		require.Equal(t, http.StatusOK, response.StatusCode)
		var manifest struct {
			BrowserModule string `json:"browser_module"`
			Files         map[string]struct {
				Path   string
				SHA256 string
				Size   int64
			} `json:"files"`
		}
		require.NoError(t, common.DecodeJson(response.Body, &manifest))
		require.Len(t, manifest.Files, 2)
		for _, file := range manifest.Files {
			result, err := server.Client().Get(server.URL + file.Path)
			require.NoError(t, err)
			body, err := io.ReadAll(result.Body)
			require.NoError(t, result.Body.Close())
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, result.StatusCode)
			assert.Equal(t, file.Size, int64(len(body)))
			assert.Equal(t, file.SHA256, fmt.Sprintf("%x", sha256.Sum256(body)))
			assert.Equal(t, "public, max-age=31536000, immutable", result.Header.Get("Cache-Control"))
		}
		module, err := server.Client().Get(server.URL + manifest.BrowserModule)
		require.NoError(t, err)
		defer module.Body.Close()
		assert.Equal(t, http.StatusOK, module.StatusCode)
		assert.Equal(t, "text/javascript; charset=utf-8", module.Header.Get("Content-Type"))
	})
}
