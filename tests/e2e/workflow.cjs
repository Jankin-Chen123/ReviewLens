module.exports = async (page, config) => {
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(30000);
  const checks = [];
  const errors = [];
  const blocked = [];
  const origin = new URL(page.url()).origin;
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const choose = async (name, label) => {
    const control = page.getByRole('combobox', { name, exact: true });
    await control.scrollIntoViewIfNeeded();
    await control.click();
    await page
      .locator('.ant-select-dropdown:visible')
      .getByText(label, { exact: true })
      .last()
      .click();
    await page.keyboard.press('Escape');
  };
  const read = async (path) => {
    const reply = await page.request.get(origin + path);
    assert(reply.ok(), `GET failed: ${path}, ${reply.status()}`);
    return (await reply.json()).data;
  };
  const submit = (path, method = 'POST') =>
    page.waitForResponse(
      (reply) =>
        new URL(reply.url()).pathname === path &&
        reply.request().method() === method,
    );
  const checked = async (promise) => {
    const reply = await promise;
    const body = await reply.json();
    assert(reply.ok(), `HTTP ${reply.status()}: ${JSON.stringify(body)}`);
    return body.data;
  };
  const mobile = async (name, anchor) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // Chart ResizeObservers run after the viewport change; wait for actual layout.
    await page.waitForFunction(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
      undefined,
      { timeout: 5000 },
    );
    await anchor.scrollIntoViewIfNeeded();
    const size = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert(
      size.width >= size.scroll,
      `Global mobile overflow (${name}): ${JSON.stringify(size)}`,
    );
    await page.screenshot({
      path: `${config.directory}/${name}-mobile.png`,
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
  };
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.context().route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || /^(data|blob):/.test(url))
      return route.continue();
    blocked.push(url);
    await route.abort();
  });
  try {
    await page.reload();
    await page.getByRole('heading', { name: '评论库', exact: true }).waitFor();
    await page.getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('menuitem', { name: '模型服务' }).click();
    await page
      .getByRole('dialog', { name: '模型服务' })
      .getByText('相似观点分组服务')
      .waitFor();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '导入评论', exact: true }).click();
    await page
      .getByRole('button', { name: '选择评论文件', exact: true })
      .setInputFiles(config.fixturePath);
    const preview = submit('/api/datasets/preview');
    await page.getByRole('button', { name: '检查文件', exact: true }).click();
    const inspected = await checked(preview);
    assert(
      inspected.accepted_count === 3 && inspected.rejected_count === 0,
      'Fixture import preview mismatch',
    );
    assert(inspected.dataset.is_mock, 'Synthetic input marker missing');
    await page
      .getByRole('heading', { name: '文件检查结果', exact: true })
      .waitFor();
    await page.screenshot({
      path: `${config.directory}/import-desktop.png`,
      animations: 'disabled',
    });
    const imported = submit('/api/datasets');
    await page
      .getByRole('button', { name: '确认导入 3 条', exact: true })
      .click();
    const datasetId = (await checked(imported)).dataset_id;
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const datasetRow = page.getByRole('article').filter({
      hasText: 'E2E 合成评论（非人工评测）',
    });
    await datasetRow
      .getByRole('button', { name: '查看评论', exact: true })
      .click();
    await page
      .getByRole('dialog', { name: '评论原文' })
      .getByRole('columnheader', { name: '原文', exact: true })
      .first()
      .waitFor();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.screenshot({
      path: `${config.directory}/datasets-desktop.png`,
      animations: 'disabled',
    });
    await mobile('datasets', datasetRow);
    checks.push('JSON preview and confirmed import through UI');
    await page.getByRole('button', { name: /去分析/ }).click();
    assert(
      !page.url().includes('#analysis'),
      'Starting from the library navigated before confirmation',
    );
    const newAnalysis = page.getByRole('dialog', { name: '新建分析' });
    await newAnalysis
      .getByText('E2E 合成评论（非人工评测）', { exact: true })
      .waitFor();
    assert(
      (await newAnalysis.getByRole('radio').count()) === 0,
      'Unexpected scope selector',
    );
    assert(
      (await newAnalysis
        .getByRole('combobox', { includeHidden: true })
        .count()) === 0 &&
        (await newAnalysis
          .getByRole('spinbutton', { includeHidden: true })
          .count()) === 0,
      'Library selection must not require reselecting a dataset',
    );
    const started = submit('/api/runs');
    await page.getByRole('button', { name: '开始分析', exact: true }).click();
    const payload = (await started).request().postDataJSON();
    assert(
      !('review_ids' in payload) && !('analytics_parameters' in payload),
      'New analysis must use all reviews and automatic grouping',
    );
    const runId = (await checked(started)).run.run_id;
    const deadline = Date.now() + 45000;
    let summary;
    do {
      summary = await read(`/api/runs/${runId}`);
      if (!['running', 'queued'].includes(summary.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    assert(
      summary.simulated &&
        summary.is_mock &&
        summary.selected_count === inspected.accepted_count &&
        summary.scope === 'analysis' &&
        summary.extraction_variant === 'validated' &&
        summary.agent_settled &&
        summary.status === 'completed',
      `Run failed: ${JSON.stringify(summary)}`,
    );
    assert(
      summary.accepted_quadruple_count === 3 && summary.narrative_count === 4,
      'Missing extraction or narrative checkpoints',
    );
    await page.getByText('处理完成', { exact: true }).first().waitFor();
    await page.getByText('模拟回答', { exact: true }).waitFor();
    await page.getByRole('tab', { name: '观点与证据', exact: true }).waitFor();
    assert(
      (await page
        .getByRole('button', { name: '继续完整分析', exact: true })
        .count()) === 0,
      'Completed full analysis offers a duplicate run',
    );
    await page.screenshot({
      path: `${config.directory}/analysis-desktop.png`,
      animations: 'disabled',
    });
    await mobile(
      'opinion-feed',
      page.getByRole('heading', { name: '分析任务', exact: true }),
    );
    const visibleAnalysis = await page.locator('main').innerText();
    assert(
      !/ATOS|HDBSCAN|KMeans|Pi 会话|UTF-16|模拟推理/.test(visibleAnalysis),
      'Analysis exposes internal terminology',
    );
    checks.push(
      'Actual Pi full tool loop, simulated labels and settled checkpoints',
    );

    await page.getByRole('button', { name: '历史任务', exact: true }).click();
    const historyDrawer = page.getByRole('dialog', {
      name: '历史任务',
      exact: true,
    });
    await historyDrawer.getByRole('button', { name: /E2E 合成评论/ }).click();
    const replyDetail = await read(`/api/runs/${runId}/reviews/e2e-reply`);
    const row = page
      .getByRole('article')
      .filter({
        has: page.getByText(replyDetail.quadruples[0].opinion, { exact: true }),
      })
      .first();
    await row.getByRole('button', { name: '查看原文', exact: true }).click();
    const drawer = page.getByRole('dialog', {
      name: '观点证据与原文',
      exact: true,
    });
    await row.getByText('当前评论', { exact: true }).waitFor();
    await row.getByText('这条评论回复的上文', { exact: true }).click();
    await row.getByText(replyDetail.context[0].text, { exact: true }).waitFor();
    const detail = await read(`/api/runs/${runId}/reviews/e2e-reply`);
    assert(
      detail.context.length === 1 &&
        detail.context[0].review_id === 'e2e-camera',
      'Reply context lost',
    );
    assert(
      detail.quadruples.every((quad) =>
        quad.evidence.every((span) => span.review_id === 'e2e-reply'),
      ),
      'Speaker evidence crossed into parent',
    );
    await row.getByRole('button', { name: '收起原文', exact: true }).click();
    checks.push(
      'Inline original review, reply context and focal speaker attribution',
    );

    await page.getByRole('tab', { name: '图表', exact: true }).click();
    const chart = page.getByRole('region', {
      name: '评论主题与情感',
      exact: true,
    });
    await chart.locator('canvas').first().waitFor();
    await chart.getByText('筛选图表', { exact: true }).click();
    await choose('图表情感筛选', '负面');
    await page
      .getByText(/当前筛选：1 条观点／1 条评论／1 名已知用户/)
      .waitFor();
    await page
      .getByRole('button', { name: '清除图表筛选', exact: true })
      .click();
    await page
      .getByText(/当前筛选：3 条观点／3 条评论／2 名已知用户/)
      .waitFor();
    const analytics = await read(`/api/runs/${runId}/clusters`);
    assert(
      analytics.result.parameters.algorithm === 'hdbscan' &&
        analytics.result.clustering_status === 'skipped' &&
        analytics.points.length === 3,
      'Small sample cluster semantics changed',
    );
    const negative = await read(
      `/api/runs/${runId}/quadruples?sentiment=negative&status=accepted&review_status=accepted`,
    );
    assert(
      negative.total === 1 && negative.items[0].review_id === 'e2e-reply',
      'Opinion query filters or run scope changed',
    );
    const spaceView = await read(
      '/api/runs/' + runId + '/space?analytics_id=' + analytics.analytics_id,
    );
    assert(
      spaceView.available && spaceView.points.length === 3,
      'Saved vectors did not produce a space',
    );
    const negativeSpace = await read(
      '/api/runs/' +
        runId +
        '/space?analytics_id=' +
        analytics.analytics_id +
        '&sentiment=negative',
    );
    const retained = spaceView.points.find(
      (point) => point.quadruple_id === negativeSpace.points[0].quadruple_id,
    );
    assert(
      JSON.stringify(retained) === JSON.stringify(negativeSpace.points[0]),
      'Filtering moved space coordinates',
    );
    const spaceRegion = chart.getByRole('region', {
      name: '观点空间',
      exact: true,
    });
    await spaceRegion.locator('.space-canvas').waitFor();
    await spaceRegion
      .getByText('全部观点（当前 3 条）', { exact: true })
      .click();
    await spaceRegion
      .locator('.space-list-grid button')
      .filter({ hasText: replyDetail.quadruples[0].opinion })
      .click();
    const selectedDetail = spaceRegion.getByRole('dialog', {
      name: '观点详情',
      exact: true,
    });
    await selectedDetail.locator('mark').waitFor();
    assert(
      (await selectedDetail.locator('blockquote').innerText()) ===
        replyDetail.quadruples[0].opinion,
      'Point selection opened a different opinion',
    );
    await selectedDetail
      .getByRole('button', { name: '查看完整评论', exact: true })
      .click();
    await drawer.locator('.focused-evidence').waitFor();
    await drawer.getByRole('button', { name: '关闭', exact: true }).click();
    await selectedDetail
      .getByRole('button', { name: '关闭观点详情', exact: true })
      .click();
    await spaceRegion
      .getByRole('button', { name: '平面查看', exact: true })
      .click();
    await spaceRegion
      .locator('.space-canvas[data-mode="plane"] canvas')
      .first()
      .waitFor();
    await spaceRegion
      .getByRole('button', { name: '三维查看', exact: true })
      .click();
    await spaceRegion
      .locator('.space-canvas[data-mode="space"] canvas')
      .first()
      .waitFor();
    await mobile('analysis', chart);

    checks.push(
      'Real Python PCA, small-sample skip, rendered charts and filter denominators',
    );

    await page.getByRole('tab', { name: '用户画像', exact: true }).click();
    const audience = page.getByRole('region', {
      name: '用户画像',
      exact: true,
    });
    await audience.getByRole('heading', { name: '评论最常提到什么' }).waitFor();
    const unknown = await read(`/api/runs/${runId}/profiles?scope=comment`);
    assert(
      unknown.items.length === 1 &&
        unknown.items[0].review_id === 'e2e-request',
      'Unknown identity was merged',
    );
    await page
      .getByRole('region', { name: '用户画像', exact: true })
      .getByText('希望小米15增加应用分身', { exact: false })
      .last()
      .waitFor();
    await mobile('audience', audience);
    await audience
      .getByRole('button', { name: /希望小米15增加应用分身/ })
      .click();
    await drawer.locator('.focused-evidence').waitFor();
    await drawer.getByRole('button', { name: '关闭', exact: true }).click();
    checks.push('Audience overview, anonymous request evidence, mobile layout');

    await page.getByRole('button', { name: '导出', exact: true }).click();
    const exporting = submit(`/api/runs/${runId}/exports`);
    await page
      .getByRole('button', { name: '生成脱敏导出', exact: true })
      .click();
    const exported = (await checked(exporting)).export;
    assert(
      exported.missing_stages.length === 0,
      'Full export has missing stages',
    );
    const archive = page.waitForEvent('download');
    await page
      .getByRole('button', { name: '下载完整 ZIP', exact: true })
      .click();
    await (await archive).saveAs(`${config.directory}/download.zip`);
    await page.getByText('单独下载文件', { exact: true }).click();
    const manifest = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出清单', exact: true }).click();
    await (await manifest).saveAs(`${config.directory}/manifest.json`);
    await page
      .getByRole('dialog', { name: '导出分析结果' })
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    checks.push('Actual browser ZIP and manifest downloads');

    await page.getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('menuitem', { name: '质量评测', exact: true }).click();
    const fileInput = page.getByLabel('测试集文件');
    const invalid = await page.request.post(origin + '/api/test-sets', {
      data: {
        schema_version: '1.0.0',
        dataset: { name: 'Missing answer', source: 'mock', is_mock: true },
        reviews: [{ review_id: 'missing', text: '未填写标准答案' }],
      },
    });
    assert(invalid.status() === 422, 'Missing standard answers were accepted');
    const importingTest = submit('/api/test-sets');
    await fileInput.setInputFiles(config.directory + '/answered.json');
    const testSet = await checked(importingTest);
    assert(
      testSet.review_count === 2 && testSet.answer_count === 2,
      'Incorrect imported reference counts',
    );
    const clean = await read(
      '/api/datasets/' + testSet.dataset_id + '/reviews',
    );
    assert(
      clean.items.every((row) => !('answer' in row)) &&
        !JSON.stringify(clean).includes('GOLD_ONLY_E2E'),
      'Answers leaked into review dataset',
    );
    const analyzing = submit(
      '/api/test-sets/' + testSet.dataset_id + '/analyze',
    );
    await page.getByRole('button', { name: '开始分析并评分' }).click();
    const assessedRun = (await checked(analyzing)).run;
    assert(
      assessedRun.scope === 'analysis',
      'Assessment did not start product analysis',
    );
    const openAssessment = page.getByRole('link', { name: '查看本次分析' });
    await openAssessment.waitFor();
    await page.getByRole('button', { name: '分析任务', exact: true }).click();
    await page
      .getByRole('heading', { name: assessedRun.dataset_name, exact: true })
      .waitFor();
    assert(
      new URL(page.url()).hash.endsWith(assessedRun.run_id),
      'Navigation selected the wrong run',
    );
    await page.getByRole('tab', { name: '图表', exact: true }).click();
    await page.getByRole('tab', { name: '用户画像', exact: true }).click();
    await page.getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('menuitem', { name: '质量评测', exact: true }).click();
    await page.reload();
    const report = page.getByRole('article', { name: '评分结果' });
    await report.waitFor({ timeout: 45000 });
    const assessment = await read('/api/test-sets/' + testSet.dataset_id);
    const score = assessment.report.score;
    assert(
      assessment.run.simulated &&
        assessment.is_mock &&
        score.tp === 1 &&
        score.fp === 1 &&
        score.fn === 1 &&
        score.f1 === 0.5,
      'Incorrect external reference comparison',
    );
    await report.getByText('50.0%', { exact: true }).first().waitFor();
    await report.getByText('“GOLD_ONLY_E2E”').waitFor();
    await mobile('score', report);
    checks.push(
      'Import external answers, isolate gold from model input, run complete product analysis and score automatically across reload',
    );
    await openAssessment.click();
    await page.reload();
    await page
      .getByRole('heading', { name: assessedRun.dataset_name, exact: true })
      .waitFor();
    await page.getByRole('tab', { name: '图表', exact: true }).click();
    await page
      .getByRole('tabpanel', { name: '图表', exact: true })
      .locator('canvas')
      .first()
      .waitFor();
    await page.getByRole('tab', { name: '用户画像', exact: true }).click();
    await page.getByRole('region', { name: '用户画像' }).waitFor();
    checks.push(
      'Assessment navigation targets the same run for progress, charts and profiles after reload',
    );
    await page.getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('menuitem', { name: '体验示例', exact: true }).click();
    const demo = page.getByRole('region', {
      name: '示例观点空间',
      exact: true,
    });
    await demo
      .locator('.space-canvas[data-mode="space"] canvas')
      .first()
      .waitFor();
    const canvasRegion = demo.locator('.space-canvas');
    const beforeRotation = await canvasRegion.screenshot({
      animations: 'disabled',
    });
    const area = await canvasRegion.boundingBox();
    await page.mouse.move(
      area.x + area.width * 0.35,
      area.y + area.height * 0.45,
    );
    await page.mouse.down();
    await page.mouse.move(
      area.x + area.width * 0.65,
      area.y + area.height * 0.6,
      { steps: 12 },
    );
    await page.mouse.up();
    assert(
      (await demo
        .getByRole('dialog', { name: '观点详情', exact: true })
        .count()) === 0,
      'Dragging opened a point detail',
    );
    const afterRotation = await canvasRegion.screenshot({
      animations: 'disabled',
    });
    assert(
      !beforeRotation.equals(afterRotation),
      'Dragging did not rotate the scene',
    );
    await demo.getByRole('button', { name: '重置视角', exact: true }).click();
    await demo.getByText('全部观点（当前 48 条）', { exact: true }).click();
    await demo
      .locator('.space-list-grid button')
      .filter({ hasText: '白天拍照很清楚' })
      .first()
      .click();
    let detailPanel = demo.getByRole('dialog', {
      name: '观点详情',
      exact: true,
    });
    await detailPanel.locator('mark').waitFor();
    assert(
      (await detailPanel.locator('mark').innerText()) === '白天拍照很清楚',
      'Demo camera highlight mismatch',
    );
    await detailPanel.locator('.space-neighbors button').first().waitFor();
    assert(
      (await detailPanel.locator('.space-neighbors button').count()) === 3,
      'Missing cosine neighbors',
    );
    const neighborsReply = page.waitForResponse(
      (reply) =>
        reply.url().includes('/neighbors') &&
        reply.request().method() === 'GET',
    );
    await detailPanel.locator('.space-neighbors button').first().click();
    await neighborsReply;
    await detailPanel.getByRole('button', { name: '关闭观点详情' }).click();
    await demo.getByRole('button', { name: '平面查看', exact: true }).click();
    await demo
      .locator('.space-canvas[data-mode="plane"] canvas')
      .first()
      .waitFor();
    await demo.getByRole('button', { name: '三维查看', exact: true }).click();
    await demo.getByText('按主题着色', { exact: true }).click();
    const themeLegend = demo.locator('.space-legend span');
    const batteryLegend = themeLegend.filter({ hasText: '续航' });
    await batteryLegend.waitFor();
    const batteryColor = await batteryLegend
      .locator('i')
      .evaluate((dot) => dot.style.backgroundColor);
    await choose('示例功能筛选', '续航');
    assert(
      (await themeLegend.allTextContents()).join() === '续航' &&
        (await demo
          .locator('.space-list-grid i')
          .evaluateAll(
            (dots, color) =>
              dots.length > 0 &&
              dots.every((dot) => dot.style.backgroundColor === color),
            batteryColor,
          )),
      'Filtered theme legend and point colors must match the named aspect',
    );
    await demo
      .locator('.space-list-grid button')
      .filter({ hasText: '通勤一天电量还够用' })
      .first()
      .click();
    detailPanel = demo.getByRole('dialog', { name: '观点详情', exact: true });
    await detailPanel.locator('mark').waitFor();
    assert(
      (await detailPanel.locator('mark').innerText()) === '通勤一天电量还够用',
      'Demo battery highlight mismatch',
    );
    await page.screenshot({
      path: config.directory + '/space-desktop.png',
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileDetail = page.getByRole('dialog', {
      name: '观点详情',
      exact: true,
    });
    await mobileDetail.locator('mark').waitFor();
    assert(
      (await mobileDetail.locator('mark').innerText()) === '通勤一天电量还够用',
      'Mobile point detail lost selection',
    );
    await page.screenshot({
      path: config.directory + '/space-mobile-detail.png',
      animations: 'disabled',
    });
    await mobileDetail
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await mobile('space', demo);
    await page
      .getByRole('dialog', { name: '体验观点空间', exact: true })
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    checks.push(
      '3D space from saved vectors, stable filtered coordinates, exact opinion evidence, cosine neighbors and mobile details',
    );
    const flatPage = await page.context().newPage();
    flatPage.on('pageerror', (error) => errors.push(error.message));
    await flatPage.addInitScript(() => {
      const context = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
        if (
          kind === 'webgl' ||
          kind === 'webgl2' ||
          kind === 'experimental-webgl'
        )
          return null;
        return Reflect.apply(context, this, [kind, ...args]);
      };
    });
    await flatPage.goto(origin + '/#analysis');
    await flatPage.getByRole('button', { name: '工具', exact: true }).click();
    await flatPage
      .getByRole('menuitem', { name: '体验示例', exact: true })
      .click();
    const flatRegion = flatPage.getByRole('region', {
      name: '示例观点空间',
      exact: true,
    });
    await flatRegion
      .locator('.space-canvas[data-mode="plane"] canvas')
      .first()
      .waitFor();
    await flatRegion
      .getByText('当前设备暂时无法显示三维图，已切换到平面查看。', {
        exact: true,
      })
      .waitFor();
    await flatRegion
      .getByText('全部观点（当前 48 条）', { exact: true })
      .click();
    await flatRegion.locator('.space-list-grid button').first().click();
    await flatRegion
      .getByRole('dialog', { name: '观点详情' })
      .locator('mark')
      .waitFor();
    await flatPage.close();
    checks.push(
      'WebGL unavailable automatically keeps the flat chart, exact point details and source evidence',
    );
    assert(errors.length === 0, `Browser errors: ${JSON.stringify(errors)}`);
    assert(
      blocked.length === 0,
      `External network attempted: ${JSON.stringify(blocked)}`,
    );
    return {
      passed: true,
      checks,
      is_mock: true,
      simulated: true,
      formal_eligible: false,
      run_id: runId,
      dataset_id: datasetId,
      test_set_id: testSet.dataset_id,
      bundle: exported.bundle,
      errors,
      blocked_external_requests: blocked,
    };
  } catch (error) {
    await page
      .screenshot({
        path: `${config.directory}/failure.png`,
        fullPage: true,
        animations: 'disabled',
      })
      .catch(() => {});
    throw error;
  }
};
