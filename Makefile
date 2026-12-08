.PHONY: dev stop ui-dev

dev:
	@bash -c '\
	echo "选择要启动的服务（输入编号，可多选如 1 2 或 12）："; \
	echo "  1) agent-pi  (端口 3001)"; \
	echo "  2) ui-dev    (端口 3100)"; \
	echo "  3) 全部"; \
	read -r choice; \
	case $$choice in \
		*3*) cd agents/pi && nohup pnpm dev > /tmp/agent-pi.log 2>&1 & \
		     cd ui-dev && exec pnpm dev ;; \
		*1*2*) cd agents/pi && nohup pnpm dev > /tmp/agent-pi.log 2>&1 & \
		       cd ui-dev && exec pnpm dev ;; \
		*1*) cd agents/pi && exec pnpm dev ;; \
		*2*) cd ui-dev && exec pnpm dev ;; \
		*) echo "无效选择: $$choice"; exit 1 ;; \
	esac'

stop:
	@lsof -ti:3001 -ti:3100 | xargs kill -9 2>/dev/null || true
	@echo "3001 / 3100 已清理"

ui-dev:
	pnpm --dir ui-dev dev
