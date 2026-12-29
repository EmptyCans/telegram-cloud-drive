package mediameta

import "math"

// EncodeThumbHash implements the standard compact ThumbHash DCT encoder
// (producing a 21-25 byte binary representation of an w x h RGBA image, w,h <= 100).
func EncodeThumbHash(w, h int, rgba []byte) []byte {
	if w <= 0 || h <= 0 || w > 100 || h > 100 || len(rgba) < w*h*4 {
		return nil
	}

	var avgR, avgG, avgB, avgA float64
	for i := 0; i < w*h; i++ {
		alpha := float64(rgba[i*4+3]) / 255.0
		avgR += alpha / 255.0 * float64(rgba[i*4])
		avgG += alpha / 255.0 * float64(rgba[i*4+1])
		avgB += alpha / 255.0 * float64(rgba[i*4+2])
		avgA += alpha
	}
	if avgA > 0 {
		avgR /= avgA
		avgG /= avgA
		avgB /= avgA
	}

	hasAlpha := avgA < float64(w*h)
	lLimit := 7
	if hasAlpha {
		lLimit = 5
	}
	maxWH := max(w, h)
	lx := max(1, int(math.Round(float64(lLimit*w)/float64(maxWH))))
	ly := max(1, int(math.Round(float64(lLimit*h)/float64(maxWH))))

	n := w * h
	l := make([]float64, n)
	p := make([]float64, n)
	q := make([]float64, n)
	a := make([]float64, n)

	for i := 0; i < n; i++ {
		alpha := float64(rgba[i*4+3]) / 255.0
		r := avgR*(1.0-alpha) + alpha/255.0*float64(rgba[i*4])
		g := avgG*(1.0-alpha) + alpha/255.0*float64(rgba[i*4+1])
		b := avgB*(1.0-alpha) + alpha/255.0*float64(rgba[i*4+2])
		l[i] = (r + g + b) / 3.0
		p[i] = (r+g)/2.0 - b
		q[i] = r - g
		a[i] = alpha
	}

	encodeChannel := func(channel []float64, nx, ny int) (dc float64, ac []float64, scale float64) {
		fx := make([]float64, w)
		for cy := 0; cy < ny; cy++ {
			for cx := 0; cx*ny < nx*(ny-cy); cx++ {
				var f float64
				for x := 0; x < w; x++ {
					fx[x] = math.Cos(math.Pi / float64(w) * float64(cx) * (float64(x) + 0.5))
				}
				for y := 0; y < h; y++ {
					fy := math.Cos(math.Pi / float64(h) * float64(cy) * (float64(y) + 0.5))
					row := y * w
					for x := 0; x < w; x++ {
						f += channel[row+x] * fx[x] * fy
					}
				}
				f /= float64(w * h)
				if cx > 0 || cy > 0 {
					ac = append(ac, f)
					if math.Abs(f) > scale {
						scale = math.Abs(f)
					}
				} else {
					dc = f
				}
			}
		}
		if scale > 0 {
			for i := range ac {
				ac[i] = 0.5 + 0.5/scale*ac[i]
			}
		}
		return dc, ac, scale
	}

	lDC, lAC, lScale := encodeChannel(l, max(3, lx), max(3, ly))
	pDC, pAC, pScale := encodeChannel(p, 3, 3)
	qDC, qAC, qScale := encodeChannel(q, 3, 3)
	var aDC, aScale float64
	var aAC []float64
	if hasAlpha {
		aDC, aAC, aScale = encodeChannel(a, 5, 5)
	}

	isLandscape := w > h
	header24 := uint32(math.Round(63.0*lDC)) |
		(uint32(math.Round(31.5+31.5*pDC)) << 6) |
		(uint32(math.Round(31.5+31.5*qDC)) << 12) |
		(uint32(math.Round(31.0*lScale)) << 18)
	if hasAlpha {
		header24 |= 1 << 23
	}

	var dimFlag uint16
	if isLandscape {
		dimFlag = uint16(ly)
	} else {
		dimFlag = uint16(lx)
	}
	header16 := dimFlag |
		(uint16(math.Round(63.0*pScale)) << 3) |
		(uint16(math.Round(63.0*qScale)) << 9)
	if isLandscape {
		header16 |= 1 << 15
	}

	hash := make([]byte, 0, 25)
	hash = append(hash,
		byte(header24),
		byte(header24>>8),
		byte(header24>>16),
		byte(header16),
		byte(header16>>8),
	)
	if hasAlpha {
		hash = append(hash, byte(uint8(math.Round(15.0*aDC))|(uint8(math.Round(15.0*aScale))<<4)))
	}

	acIndex := 0
	writeAC := func(vals []float64) {
		for _, v := range vals {
			nibble := byte(math.Max(0, math.Min(15, math.Round(15.0*v))))
			if acIndex&1 == 0 {
				hash = append(hash, nibble)
			} else {
				hash[len(hash)-1] |= nibble << 4
			}
			acIndex++
		}
	}
	writeAC(lAC)
	writeAC(pAC)
	writeAC(qAC)
	if hasAlpha {
		writeAC(aAC)
	}
	return hash
}
