import express from 'express';
import { checkSubscriptionLimit } from '../middleware/subscriptionLimits.middleware.js';
import { chartGenerationService } from '../services/chartGenerationService.js';
import { requireAuth } from '../middleware/auth.middleware.js';

const router = express.Router();

function validateChartGeneration(req, res, next) {
  const { chartData } = req.body || {};
  if (!chartData) return res.status(400).json({ success: false, error: 'Chart data is required' });
  if (!chartData.type || !chartData.data) return res.status(400).json({ success: false, error: 'Invalid chart data format. Must include type and data fields.' });
  next();
}

// Generate chart from JSON data
router.post('/generate', requireAuth, validateChartGeneration, checkSubscriptionLimit('chart'), async (req, res) => {
  try {
    const { chartData } = req.body;

    // Generate chart images
    const result = await chartGenerationService.generateChart(chartData);

    if (!result.success) {
      return res.status(500).json({
        success: false,
        error: result.error || 'Failed to generate chart'
      });
    }

    // Convert buffers to base64 for transmission
    const response = {
      success: true,
      chartId: result.chartId,
      preview: {
        data: result.preview.buffer.toString('base64'),
        mimeType: result.preview.mimeType,
        width: result.preview.width,
        height: result.preview.height
      },
      full: {
        data: result.full.buffer.toString('base64'),
        mimeType: result.full.mimeType,
        width: result.full.width,
        height: result.full.height
      }
    };

    res.json(response);
  } catch (error) {
    console.error('Chart generation error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Internal server error'
    });
  }
});

// Get supported chart types
router.get('/types', async (req, res) => {
  res.json({
    success: true,
    types: [
      { value: 'flow', label: 'Flow Chart', category: 'diagram' },
      { value: 'bar', label: 'Bar Chart', category: 'chart' },
      { value: 'line', label: 'Line Chart', category: 'chart' },
      { value: 'pie', label: 'Pie Chart', category: 'chart' },
      { value: 'mindmap', label: 'Mind Map', category: 'diagram' },
      { value: 'gantt', label: 'Gantt Chart', category: 'timeline' },
      { value: 'scatter', label: 'Scatter Plot', category: 'chart' },
      { value: 'area', label: 'Area Chart', category: 'chart' },
      { value: 'radar', label: 'Radar Chart', category: 'chart' },
      { value: 'tree', label: 'Tree Diagram', category: 'diagram' },
      { value: 'network', label: 'Network Diagram', category: 'diagram' },
      { value: 'sankey', label: 'Sankey Diagram', category: 'flow' },
      { value: 'bubble', label: 'Bubble Chart', category: 'chart' },
      { value: 'heatmap', label: 'Heat Map', category: 'chart' },
      { value: 'waterfall', label: 'Waterfall Chart', category: 'chart' }
    ]
  });
});

export default router;
