package controller

import (
	"net/http"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
)

// SDKCapabilities describes the current routing generation without exposing
// plugin sources, channel configuration or administrator runtime information.
func SDKCapabilities(c *gin.Context) {
	groups, err := getModelListGroups(c)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"code": "models_unavailable", "message": "Unable to resolve model groups"}})
		return
	}
	var app *model.OAuthApp
	if clientID := common.GetContextKeyString(c, constant.ContextKeyOAuthAppClientID); clientID != "" {
		app, err = service.LoadOAuthAppByClientID(clientID)
		if err != nil || app == nil || !app.IsEnabled() {
			c.JSON(http.StatusForbidden, gin.H{"error": gin.H{"code": "access_denied", "message": "OAuth application is unavailable"}})
			return
		}
	}
	modelLimitEnabled := common.GetContextKeyBool(c, constant.ContextKeyTokenModelLimitEnabled)
	limit, _ := common.GetContextKey(c, constant.ContextKeyTokenModelLimit)
	modelLimit, _ := limit.(map[string]bool)
	visible := make(map[string]bool)
	models := make([]string, 0)
	for _, name := range service.GetGroupsEnabledModels(groups.ownerGroups) {
		if app != nil && !app.AllowsModel(name) {
			continue
		}
		if modelLimitEnabled && !middleware.TokenModelLimitAllows(modelLimit, name) && !middleware.TokenModelLimitAllows(modelLimit, ratio_setting.RoutingMatchModelName(name)) {
			continue
		}
		models = append(models, name)
		visible[name] = true
	}
	slices.Sort(models)
	generation := jsplugin.DefaultRegistry.Generation()
	protocols := make([]gin.H, 0)
	for _, definition := range jsplugin.HostProtocols() {
		operations := make([]gin.H, 0, len(definition.Operations))
		for _, operation := range definition.Operations {
			operations = append(operations, gin.H{"name": operation.Name, "methods": operation.Methods, "path": operation.Path, "body_kinds": operation.BodyKinds})
		}
		protocols = append(protocols, gin.H{"name": definition.Name, "operations": operations})
	}
	plugins := make([]gin.H, 0)
	for _, plugin := range generation.Plugins() {
		pluginModels := make([]string, 0)
		for _, name := range plugin.Meta.Models {
			if visible[name] {
				pluginModels = append(pluginModels, name)
			}
		}
		if len(pluginModels) == 0 {
			continue
		}
		claims := make([]gin.H, 0)
		for _, claim := range plugin.Meta.Protocols {
			claimModels := make([]string, 0)
			for _, name := range pluginModels {
				if len(claim.Models) == 0 || slices.Contains(claim.Models, name) {
					claimModels = append(claimModels, name)
				}
			}
			if len(claimModels) > 0 {
				claims = append(claims, gin.H{"name": claim.Name, "supports": append([]string{}, claim.Supports...), "models": claimModels})
			}
		}
		routes := make([]gin.H, 0)
		for _, group := range generation.RouteGroups() {
			for _, binding := range group.Bindings {
				if binding.Plugin.Meta.Key != plugin.Meta.Key || (!binding.Pinned && !binding.OwnPrefix) {
					continue
				}
				routeModels := make([]string, 0)
				for _, name := range pluginModels {
					if len(binding.Route.Models) == 0 || slices.Contains(binding.Route.Models, name) {
						routeModels = append(routeModels, name)
					}
				}
				if len(routeModels) == 0 {
					continue
				}
				route := gin.H{"method": binding.Route.Method, "path": binding.Route.Path, "type": binding.Route.Type, "task_id_param": binding.Route.TaskIDParam, "models": routeModels}
				if binding.Route.RetainResult != nil {
					route["retain_result"] = *binding.Route.RetainResult
				}
				routes = append(routes, route)
			}
		}
		plugins = append(plugins, gin.H{"key": plugin.Meta.Key, "version": plugin.Meta.Version, "models": pluginModels, "protocols": claims, "routes": routes})
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, gin.H{"schema_version": 1, "generation": generation.Number, "models": models, "protocols": protocols, "plugins": plugins})
}

// OAuthOrderStatus returns only the caller's app-scoped payment state. Provider
// payloads and channel credentials never enter the external integration API.
func OAuthOrderStatus(c *gin.Context) {
	user, app, ok := oauthAppAccess(c, model.OAuthScopeAPIRead)
	if !ok {
		return
	}
	tradeNo := strings.TrimSpace(c.Param("order_id"))
	if tradeNo == "" || len(tradeNo) > 255 {
		c.JSON(http.StatusNotFound, gin.H{"error": "not_found", "error_description": "Order not found"})
		return
	}
	var status string
	var completedAt int64
	switch c.Param("kind") {
	case "product":
		if order := model.GetAppProductOrderByTradeNo(tradeNo); order != nil && order.UserId == user.Id && order.AppId == app.Id {
			status, completedAt = order.Status, order.CompleteTime
		}
	case "subscription":
		if order := model.GetSubscriptionOrderByTradeNo(tradeNo); order != nil && order.UserId == user.Id && order.AppId == app.Id {
			status, completedAt = order.Status, order.CompleteTime
		}
	case "topup":
		if order := model.GetTopUpByTradeNo(tradeNo); order != nil && order.UserId == user.Id && order.AppId == app.Id {
			status, completedAt = order.Status, order.CompleteTime
		}
	}
	if status == "" {
		c.JSON(http.StatusNotFound, gin.H{"error": "not_found", "error_description": "Order not found"})
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, gin.H{"order_id": tradeNo, "kind": c.Param("kind"), "status": status, "completed_at": completedAt})
}
